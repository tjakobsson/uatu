# Spec Delta

## Purpose

Let a reader continue a single conversation with another coding CLI without manually reconstructing its history or transferring control of unfinished work.

## ADDED Requirements

### Requirement: Send commits the switch
Choosing another CLI SHALL stage a local destination for the next ordinary prompt. Only acceptance of that prompt SHALL change the active agent for the conversation. The switch SHALL NOT transfer pending work, approvals, or agent-specific configuration.

#### Scenario: Choose and reconsider
- **WHEN** a reader chooses another CLI, changes its model, then selects the current CLI again without sending
- **THEN** no native conversation is created, no history is transferred and no other client sees a switch
- **AND** the original draft, attachments, selection and configuration remain available

#### Scenario: Send to a different CLI
- **WHEN** the target accepts the first prompt after a switch
- **THEN** every subscribed client sees the same conversation with a boundary naming the new CLI, followed by the prompt once and the new agent's activity
- **AND** the effective model, mode, effort, context meter and controls follow that CLI rather than the previous one
- **AND** returning to a CLI restores its own known configuration unless the reader explicitly changed it

#### Scenario: Unable to send
- **WHEN** the target is unavailable, lacks a usable login, rejects the request or cannot accept a draft attachment
- **THEN** the reader sees the reason, keeps the draft and can return to the original agent
- **AND** a definite refusal leaves no visible switch, duplicate chooser entry or fallback send

#### Scenario: Commands cannot accidentally initiate a handoff
- **WHEN** a switch is staged and the reader tries a local history action, a side question or an agent slash command instead of an ordinary prompt
- **THEN** Chat explains how to send an ordinary prompt or cancel the switch without treating the command as prose or transferring history

### Requirement: Only an idle conversation can change CLI
The workspace SHALL verify that the source and any resumed destination are idle at admission. Active or unconfirmed turns, queued or steering input, outstanding interactions, unfinished background work, pending wakeups, staged reverts and indeterminate liveness SHALL block switching. Waiting SHALL NOT implicitly schedule the switch.

#### Scenario: Unfinished work arrives while the picker is open
- **WHEN** another client starts work or any blocker appears between selection and Send
- **THEN** the workspace refuses the switch, names the blocker and preserves both the draft and the original work
- **AND** clearing the blocker does not dispatch the draft

#### Scenario: Concurrent clients and retries
- **WHEN** two clients submit different destinations from the same conversation revision
- **THEN** at most one switch is admitted and the stale client must refresh and deliberately resubmit
- **AND** a retry of the same accepted operation returns its outcome without duplicating a session, handoff, prompt or boundary

#### Scenario: Lost acknowledgement
- **WHEN** the workspace cannot establish whether the destination accepted a switch
- **THEN** it reports an uncertain outcome and reconciles before permitting another dispatch, including after a restart
- **AND** it never silently resends to either CLI

### Requirement: Automatic handoff carries useful bounded context
On a switch the destination SHALL receive attributed prior context with the next request, without depending on an MCP call. A first visit SHALL use eligible visible history; a reliably resumed session SHALL receive only what it missed. The handoff SHALL identify omissions and preserve the reader's new prompt in full.

#### Scenario: First visit and return
- **WHEN** OpenCode answers, Claude Code reviews the answer, then the reader returns to the same OpenCode session
- **THEN** Claude Code receives the earlier exchange and OpenCode receives the intervening review without a second copy of its own exchange
- **AND** a fresh session replacing a definitively non-resumable session receives a bounded handoff from the available conversation rather than assuming it remembers prior turns

#### Scenario: Long thread or small context window
- **WHEN** eligible history does not fit the lesser of the 16,000-token history allowance and the destination's remaining safe budget
- **THEN** the handoff prioritizes the original request when not already known, recent exchanges, reader notes and quoted text, then selected outcomes such as command status, exit code and changed file paths
- **AND** omitted or shortened entries have retrievable references; old context is reduced before the new request
- **AND** if the request itself cannot fit, Chat reports that and retains the draft

#### Scenario: Safe history on every transfer
- **WHEN** a conversation includes an interrupted reply, a reverted exchange, a quoted instruction, a tool call, an image and a previous handoff
- **THEN** eligible partial text is marked as partial, quoted text stays attributed as data and an activity outcome grants no authority
- **AND** neither automatic transfer nor lookup includes reverted or unsent content, reasoning traces, raw tool inputs or outputs, attachment files, approval state, child transcripts or nested handoff envelopes
- **AND** the reader sees only the original prompt text in live, reloaded and restored turns

### Requirement: The receiving CLI can read omitted history via MCP
Claude Code, OpenCode 2.x and Antigravity SHALL each support a read-only `thread_read` tool through Uatu MCP. It SHALL return bounded pages and text slices of eligible history belonging to the caller's current conversation only. No user MCP setup SHALL be required.

#### Scenario: Retrieve an omitted item
- **WHEN** any supported CLI follows a reference to an older item or requests another history page
- **THEN** it receives attributed text or selected outcomes with continuation information and no side effects on the conversation or workspace
- **AND** truncated text can be read to completion within successive bounded calls

#### Scenario: Wrong or stale caller
- **WHEN** a call has no verified binding, comes from a retired session, or supplies another thread's reference, a stale cursor or a hidden item
- **THEN** the tool refuses the read without disclosing unrelated content or allowing a caller to name an arbitrary session or path

#### Scenario: Temporary MCP outage
- **WHEN** a working tool connection is lost
- **THEN** Uatu reports the unavailable lookup truthfully, keeps existing chat usable and does not widen history access or replay a prompt to recover
