# Spec Delta

## MODIFIED Requirements

### Requirement: Users can discover, create, resume, and inspect workspace conversations

The authenticated workspace API SHALL discover, create, and paginate resumable workspace conversations while preserving OpenCode ownership of native identity and durable native history across restarts.

#### Scenario: An authenticated client discovers, creates, or reads workspace conversations, including after a restart
- **WHEN** an authenticated client discovers, creates, or reads workspace conversations, including after a restart
- **THEN** The authenticated workspace API SHALL list resumable OpenCode conversations associated with the selected workspace directory, create a new conversation, and return paginated normalized history for a selected conversation.
- **AND** Native session identity and durable provider history SHALL remain owned by OpenCode; UatuCode SHALL retain only the identifiers, ordering, delivery and presentation information needed to reconnect, join and render the sessions without storing another transcript.
- **AND** Restarting UatuCode or its workspace-scoped OpenCode service MUST NOT by itself erase completed conversation history.

#### Scenario: Existing workspace conversation appears after restart
- **WHEN** an OpenCode conversation has completed turns in a workspace and the UatuCode workspace restarts
- **THEN** the conversation appears in the Chat inventory and can be resumed with its prior history

#### Scenario: New conversation starts empty
- **WHEN** the user creates a conversation from Chat
- **THEN** OpenCode creates it in the selected workspace directory
- **AND** the client receives its server-issued identity and an empty initial timeline

#### Scenario: Older history is paginated
- **WHEN** a conversation has more history than the initial page limit
- **THEN** the client can request older items with an opaque server-issued cursor
- **AND** items are not duplicated or reordered across adjacent pages

### Requirement: Chat separates identity from conversation controls
The Chat header SHALL place workspace and agent identity on its own row above the conversation selector and actions in desktop and touch layouts. It SHALL show the active CLI, distinguish a staged destination and offer switching from the agent name when supported. Conversation controls SHALL remain usable at the minimum supported panel width.

#### Scenario: Desktop Chat uses an uncrowded two-row header
- **WHEN** Chat is open in the desktop side panel
- **THEN** workspace and agent identity occupy a row above the conversation controls
- **AND** the conversation selector and actions remain within the header width

#### Scenario: The identity row follows the conversation
- **WHEN** a user switches from a conversation active on one agent to a conversation active on another
- **THEN** the identity row names the newly selected conversation's agent

#### Scenario: Switch from the header on desktop or touch
- **WHEN** a reader activates the agent name by keyboard, pointer or touch
- **THEN** the picker distinguishes the active agent, shows eligible alternatives and explains unavailable choices or unfinished work
- **AND** selecting a destination shows its name, its available configuration and that conversation context will be shared on Send
- **AND** dismissal returns focus without changing the conversation, and New conversation remains a separate action

### Requirement: Chat supports reversible conversation undo and redo

On agents declaring reversible history, Chat SHALL offer local `/undo`, `/redo`, Revert message and Restore for turns since the most recent CLI switch, reconciling history/files across clients. Undo and Revert MUST NOT overwrite other clients' private drafts. The invoking client's composer SHALL receive boundary text/attachments and clear on full restoration. Revert SHALL preserve pending input, pause delivery safely and admit replacement prompts before older queued work.

#### Scenario: A reversible-history agent offers local Undo, Redo, and direct Revert message
- **WHEN** the connected agent declares reversible-history support, including before local Undo, Redo or direct Revert is invoked
- **THEN** Chat SHALL offer local `/undo` and `/redo` commands that operate on the selected conversation and MUST NOT send those command strings as ordinary prompts or provider-defined slash commands.
- **AND** Each visible user turn in the current segment of the main transcript SHALL also offer a direct Revert message action.
- **AND** Undo SHALL stage the previous visible user turn in that segment as the conversation's revert boundary; direct Revert SHALL stage the selected eligible user turn in one boundary mutation rather than repeated Undo mutations.
- **AND** Both SHALL hide the boundary turn and all later work from the current transcript and restore affected workspace files through the agent's revert operation.
- **AND** The invoking client SHALL receive the boundary turn's non-synthetic prompt text and any still-available attachments as an editable composer draft; other clients' private drafts MUST NOT be overwritten.

#### Scenario: Returning to the original CLI does not reopen old checkpoints
- **WHEN** OpenCode runs a turn, Claude Code changes files, then OpenCode runs another turn
- **THEN** only the latest OpenCode segment is reversible, even if the native session remembers earlier checkpoints
- **AND** older turns remain readable but lack Revert actions, and direct requests crossing the switch are refused before interrupting work or touching files

#### Scenario: Undo interrupts running work or stages a revert while queued messages and steers are pending
- **WHEN** Undo interrupts running work or stages a revert while queued messages and steers are pending
- **THEN** If work is running, Undo SHALL interrupt it before changing the boundary.
- **AND** Messages queued behind that work MUST NOT be admitted between interruption and the completed revert.
- **AND** Existing pending messages SHALL remain visible and removable but paused while a revert is staged.
- **AND** They SHALL resume only after Redo clears the revert or after the user submits a replacement prompt, with that replacement admitted before the older held queue resumes.
- **AND** When the agent declares `steering`, the replacement SHALL be sent as a steer.
- **AND** Messages held in the workspace's queue SHALL stay pending rather than being discarded.
- **AND** Steers already pending with the agent SHALL be delivered together with the replacement, the oldest first.
- **AND** When Undo succeeds while messages are pending with the agent, Chat's undo confirmation SHALL count those steers without repeating their message text and say that they will be delivered together with the replacement.

#### Scenario: The user repeats Undo, advances Redo, restores a hidden turn, or submits a replacement prompt
- **WHEN** the user repeats Undo, advances Redo, restores a hidden turn, or submits a replacement prompt
- **THEN** Repeated Undo SHALL move the boundary backward one visible user turn at a time without crossing a switch.
- **AND** While a boundary is staged, Chat SHALL list the hidden user turns from the boundary onward and offer a Restore message action for each.
- **AND** Redo SHALL move forward one hidden user turn at a time.
- **AND** Restoring a selected hidden turn SHALL make history current through that turn in one mutation by staging the following hidden user turn, or SHALL clear the boundary when the selected turn is newest.
- **AND** The invoking client's composer SHALL receive the next boundary turn when one remains and SHALL clear when the original transcript is fully restored.
- **AND** Submitting a replacement prompt while a revert is staged SHALL commit the reverted history before starting the replacement turn, after which the hidden turns can no longer be restored by Redo or Restore.

#### Scenario: A boundary mutation succeeds, is retried, or fails during interruption or revert
- **WHEN** a boundary mutation succeeds, is retried, or fails during interruption or revert
- **THEN** Every successful boundary change SHALL reconcile the authoritative conversation so all connected clients agree on visible history and workspace state.
- **AND** Mutation retries MUST be idempotent.
- **AND** If interruption or the requested boundary change fails, Chat SHALL report the failure and MUST NOT claim that history or files changed.

#### Scenario: Undo and redo are offered only when supported
- **WHEN** the connected agent declares reversible-history support
- **THEN** Chat offers `/undo` and `/redo` as local commands
- **AND** invoking them does not send their text as an ordinary prompt or provider-defined command

#### Scenario: Unsupported agents do not expose reversible history
- **WHEN** the connected agent does not declare reversible-history support
- **THEN** Chat does not offer Undo or Redo controls
- **AND** a direct request to mutate the revert boundary is refused without changing the conversation

#### Scenario: Undo restores the latest user turn for editing
- **WHEN** the user invokes Undo with no revert currently staged and the current segment contains a user turn
- **THEN** the latest visible user turn and all later work disappear from the visible transcript
- **AND** affected workspace files return to their state before that turn
- **AND** the invoking client's composer receives the turn's non-synthetic text and available attachments

#### Scenario: A selected visible message becomes the boundary directly
- **WHEN** the user invokes Revert message on an earlier visible user turn in the current segment
- **THEN** that selected turn and every later turn disappear from the visible transcript
- **AND** the agent receives one revert operation naming the selected turn
- **AND** the invoking client's composer receives the selected turn for editing

#### Scenario: Undo interrupts active work before reverting
- **WHEN** the user invokes Undo while the selected conversation is running with a reversible turn in the current segment
- **THEN** the active turn is interrupted before the revert boundary changes
- **AND** no queued message is admitted during that transition

#### Scenario: Queued messages pause behind a staged revert
- **WHEN** Undo succeeds while messages are pending
- **THEN** the pending messages remain visible and removable, presented as paused
- **AND** none is delivered while the revert remains staged

#### Scenario: Repeated Undo walks backward by user turn
- **WHEN** a revert is staged and the user invokes Undo again with an earlier turn in this segment
- **THEN** the boundary moves to the preceding visible user turn
- **AND** the invoking client's composer receives that earlier turn for editing

#### Scenario: Redo walks forward through hidden turns
- **WHEN** more than one user turn is hidden behind a staged revert and the user invokes Redo
- **THEN** the boundary advances to the next hidden user turn
- **AND** that turn becomes the invoking client's editable composer draft

#### Scenario: Redo clears the newest boundary
- **WHEN** the boundary is at the newest hidden user turn and the user invokes Redo
- **THEN** the staged revert is cleared
- **AND** the original transcript and workspace state become current again
- **AND** paused queued messages may resume

#### Scenario: Reverted messages remain visible in a restore dock
- **WHEN** a revert boundary is staged
- **THEN** Chat lists every hidden user turn from the boundary onward outside the active transcript
- **AND** each listed turn offers a Restore message action
- **AND** every connected client sees the same list without losing its private composer draft

#### Scenario: Restore advances through the selected hidden message
- **WHEN** the user restores a hidden user turn that has later hidden turns
- **THEN** the boundary advances to the following hidden user turn in one mutation
- **AND** the selected turn and its prior history return to the active transcript
- **AND** the invoking client's composer receives the following boundary turn

#### Scenario: Restoring the newest hidden message clears the boundary
- **WHEN** the user restores the newest hidden user turn
- **THEN** the staged revert is cleared
- **AND** the original timeline and workspace state become current again
- **AND** the invoking client's restored composer draft is cleared

#### Scenario: A replacement prompt commits the reverted branch
- **WHEN** the user edits the restored draft and submits it while a revert is staged
- **THEN** the hidden history is committed as reverted before the replacement turn starts
- **AND** the replacement is admitted before previously held messages resume
- **AND** Redo no longer restores the discarded branch

#### Scenario: A replacement on a steering agent is a steer
- **WHEN** the agent declares `steering` and the user submits a replacement prompt while a revert is staged and messages are pending
- **THEN** the replacement is sent as a steer
- **AND** the messages held in the workspace's queue remain pending
- **AND** steers already pending with the agent are delivered with the replacement, the oldest first

#### Scenario: The undo confirmation counts pending steers
- **WHEN** the agent declares `steering` and Undo succeeds while the dock holds pending steers
- **THEN** Chat's undo confirmation counts the pending steers
- **AND** says they will be delivered together with the replacement prompt

#### Scenario: Other clients reconcile without losing private drafts
- **WHEN** one client successfully changes the revert boundary
- **THEN** every connected client reconciles to the same visible conversation and workspace state
- **AND** only the invoking client's composer draft is replaced

#### Scenario: Retried undo does not move twice
- **WHEN** a client retries the same Undo mutation after losing its response
- **THEN** the conversation boundary changes at most once for that request

#### Scenario: Failed undo preserves current state
- **WHEN** interruption or the agent's revert operation fails
- **THEN** Chat reports the failure
- **AND** does not claim that the transcript, composer, queue, or workspace files were reverted

#### Scenario: Undo at the oldest boundary is harmless
- **WHEN** no earlier visible user turn exists in the current segment and the user invokes Undo
- **THEN** Chat reports that there is nothing more to undo
- **AND** the current revert boundary and workspace state do not change

#### Scenario: Redo without a staged revert is harmless
- **WHEN** no revert is staged and the user invokes Redo
- **THEN** Chat reports that there is nothing to redo
- **AND** the conversation and workspace state do not change
