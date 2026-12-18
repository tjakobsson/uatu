## MODIFIED Requirements

### Requirement: Session signals surface as status, not silence

Routine Claude Code signals SHALL surface where they affect waiting: retry and compaction status, fallback attribution, recalled context, and plan standing. Rate-limit rejections, and warnings near the limit, SHALL appear once with reset time in the composer summary and readout, MUST NOT become timeline content, and SHALL update in place, retire when requests are allowed, and announce changes to assistive technology. Login-level plan usage SHALL remain readable on demand, not only after turns.

#### Scenario: Waiting signals name their native cause
- **WHEN** Claude Code retries an API request, compacts, switches to a fallback model after refusal, or recalls memories
- **THEN** retries show a retrying state with the reason where reported, and active compaction shows compacting
- **AND** fallback work is attributed to its fallback model in the timeline, and recalled memories appear inline as recalled context

#### Scenario: Plan summary and expanded readout expose only reported utilization
- **WHEN** the login reports plan utilization or its reported utilization is presented in the summary or readout
- **THEN** plan utilization appears beside context usage as a compact summary naming each window and percentage in plain words, calling the 5-hour window session and the 7-day window week; it warns at or past 80% in any window or while a rate-limit warning stands
- **AND** a standing rejection instead says requests are rate limited, names the reset, and is marked rejection
- **AND** activating the summary opens a readout naming the plan and every reported window, percentage, and reset as both clock time and relative time, using reported labels for per-model weekly windows and model-scoped buckets
- **AND** enabled extra-usage credits use amounts in the login's currency regardless of wire unit, deriving percentage from amounts only when none is stated; reported conversation cost and per-model token totals are shown
- **AND** a login reporting only the two base windows shows only those

#### Scenario: A login without plan limits has no invented plan display
- **WHEN** the login has no plan limits
- **THEN** no plan summary is shown unless a rate-limit standing exists, which the summary carries
- **AND** where conversation cost is still reported, the summary states that cost instead and opens only conversation cost and per-model totals, without plan name, windows, or sidebar control

#### Scenario: Login reports survive conversation and workspace lifecycles
- **WHEN** the workspace retains, reads, or presents plan usage, including conversation reopening, client reloads, workspace restarts, or rate-limit standing changes
- **THEN** the newest report from any of its Claude Code conversations remains retained with its windows and read time across those lifecycles
- **AND** conversations without their own report show that last-known report in summary and readout with when it was read and how long ago, marked stale after ten minutes but still readable
- **AND** a rate-limit standing MUST NOT displace the windows; the readout shows both

#### Scenario: On-demand usage reads use live sessions before temporary sessions
- **WHEN** the readout is presented or any plan-usage read is requested, starts, or settles, including an automatic read
- **THEN** the readout offers a read-plan-usage-now control, and reads use an already-live Claude Code session, including an in-flight turn or background work, without interruption
- **AND** without a live session, a user-requested read starts a conversation session and lets it retire after the read without adding a message
- **AND** a workspace without a Claude Code conversation still answers without adding one to inventory
- **AND** every read refreshes the conversation it used with a fresh context report and that conversation's totals, as a turn-end read does
- **AND** while reading the control says so and additional requests join the read; failure keeps the last-known figures and states why it failed

#### Scenario: Only an already-live session refreshes stale usage unasked
- **WHEN** a readout opens with a stale last-known report
- **THEN** an already-live Claude Code session refreshes it without a click

#### Scenario: Unrequested plan reads cannot start a session
- **WHEN** a plan-usage read was not requested by the user
- **THEN** it MUST NOT start a session

#### Scenario: A retry is not a silent stall
- **WHEN** Claude Code retries a failed API request
- **THEN** the composer status shows a retrying state
- **AND** it returns to working when the request succeeds

#### Scenario: A rate limit names its reset
- **WHEN** Claude Code reports a plan rate limit rejection, or a warning that stands
- **THEN** the composer's plan summary is marked at that level
- **AND** the readout it opens names the limit's window and when it resets

#### Scenario: An early-pace warning is not a standing
- **WHEN** Claude Code reports a 7-day rate-limit warning with 34% of the week used and no passed threshold at or past 80%, and no other reported window is at or past 80%
- **THEN** no rate-limit standing is presented and no "approaching" message is shown
- **AND** the composer summary reads its windows' percentages without being marked as a warning

#### Scenario: A warning near the limit stands
- **WHEN** Claude Code reports a rate-limit warning with 80% or more of the window used, or a passed threshold of 80% or more, or neither figure
- **THEN** the standing is presented and the composer summary is marked as a warning
- **AND** a later warning whose figures fall below 80% retires it

#### Scenario: A rate limit is not timeline content
- **WHEN** Claude Code reports a plan rate limit warning or rejection
- **THEN** the timeline gains no row for it
- **AND** the conversation's messages, tool activity, and task rows are unchanged

#### Scenario: A standing is stated once, not once per report
- **WHEN** the login reports the same rate-limit standing across many turns
- **THEN** the conversation presents one standing, updated in place
- **AND** it is retired once the login reports that requests are allowed again

#### Scenario: A rejection says requests are blocked
- **WHEN** the login rejects a request for having reached a window's limit, resetting at 06:00
- **THEN** the composer summary states that requests are rate limited and that the limit resets at 06:00
- **AND** the summary is marked as a rejection

#### Scenario: A rate limit without a plan still has somewhere to go
- **WHEN** the login reports no plan utilization but a rate-limit standing exists
- **THEN** the composer summary is shown carrying that standing

#### Scenario: A changed standing is announced
- **WHEN** a rate-limit standing begins, changes level, or is retired
- **THEN** the change is announced to assistive technology
- **AND** a retired warning is announced as a cleared warning, while only a retired rejection says requests are allowed again

#### Scenario: A refusal fallback is attributed truthfully
- **WHEN** a turn is retried on a fallback model after a refusal
- **THEN** the assistant content from the retry is attributed to the fallback model

#### Scenario: Plan usage reads in plain words
- **WHEN** the login reports 9% of the 5-hour window and 25% of the 7-day window used
- **THEN** the composer summary reads "Session 9% · Week 25%"
- **AND** it is not marked as a warning

#### Scenario: A nearly spent window warns
- **WHEN** any reported window is at or past 80%
- **THEN** the composer summary is marked as a warning

#### Scenario: A warned window keeps its figures
- **WHEN** a rate-limit warning stands for a window the base summary does not name
- **THEN** the composer summary still reads its windows' percentages
- **AND** it is marked as a warning

#### Scenario: The readout names every window and its reset
- **WHEN** the reader activates the plan summary
- **THEN** each reported window shows its name, percentage, and reset as a clock time and a relative time
- **AND** the plan name is shown

#### Scenario: Extra-usage credits read as money
- **WHEN** a Pro login has 85 € of extra usage enabled, none of it spent, and states no percentage
- **THEN** the readout's extra-usage row reads 0,00 € of 85,00 € (in the reader's locale)
- **AND** its percentage reads 0%

#### Scenario: Per-model windows appear under their own labels
- **WHEN** the login reports a weekly Opus window and a model-scoped bucket labelled "Fable"
- **THEN** the readout lists "Week · Opus" and "Week · Fable" with their own percentages and resets

#### Scenario: Conversation cost is stated
- **WHEN** the agent reports this conversation's cost and per-model usage
- **THEN** the readout shows the total cost and, per model, input and output tokens with that model's cost
- **AND** the figures are accumulated across the conversation's turns, including turns that ran as separate resumed agent queries, with per-model rows merged by model

#### Scenario: A tally that began mid-conversation says so
- **WHEN** the workspace process first saw the conversation after its first user message (it was restarted mid-conversation)
- **THEN** the readout's block is titled "This conversation · since HH:MM" rather than "This conversation"

#### Scenario: A minimal report degrades cleanly
- **WHEN** the login reports only the 5-hour and 7-day windows
- **THEN** the summary and readout show those two and nothing else

#### Scenario: Windows without a base percentage are still a plan
- **WHEN** the login reports only a model-scoped bucket, or base windows with a reset and no percentage
- **THEN** the composer summary names the first window that has a percentage, else reads "Plan usage"
- **AND** activating it shows those windows as rows, and is not the cost-only readout

#### Scenario: No plan, no summary
- **WHEN** the login has no plan limits (an API-key session), the agent reports no conversation cost, and no rate-limit standing exists
- **THEN** no summary is shown beside the composer

#### Scenario: No plan, the cost is still reachable
- **WHEN** the login has no plan limits and the agent reports this conversation's accumulated cost
- **THEN** the composer summary states the cost, as "$1.23 this conversation"
- **AND** activating it shows only this conversation's cost and per-model usage, with no plan name or windows

#### Scenario: A reopened conversation shows the last-known plan
- **WHEN** a Claude Code conversation is opened after a reload, a workspace switch, or a workspace restart, and no turn has ended since
- **THEN** the composer summary reads the workspace's last-known windows
- **AND** the readout states when they were read and how long ago

#### Scenario: A stale report says so
- **WHEN** the last-known report was read more than ten minutes ago
- **THEN** the summary and readout still show its figures
- **AND** they are marked stale

#### Scenario: A standing does not empty the readout
- **WHEN** a rate-limit warning stands for a conversation that has no plan report of its own and the workspace holds a last-known report
- **THEN** the readout shows the standing and the last-known windows together

#### Scenario: A busy session answers without interruption
- **WHEN** the reader asks for a read while the conversation runs a long background task
- **THEN** the windows are refreshed from that session
- **AND** the task continues, with no message or turn added to the conversation

#### Scenario: An idle conversation is started for the read
- **WHEN** the reader asks for a read and the conversation's session is retired
- **THEN** a session is started, the windows are read, and the session retires again
- **AND** the conversation gains a fresh context report and no message

#### Scenario: A workspace without a conversation still answers
- **WHEN** the reader asks for a read and the workspace has no Claude Code conversation
- **THEN** the windows are read
- **AND** the conversation inventory is unchanged

#### Scenario: One read at a time
- **WHEN** the reader activates the read control while a read is in flight
- **THEN** the control shows the read in progress
- **AND** no second read is started

#### Scenario: A failed read keeps the figures
- **WHEN** a read times out or the login refuses it
- **THEN** the last-known windows remain shown
- **AND** the readout states that the read failed and why

#### Scenario: A live session refreshes a stale report unasked
- **WHEN** the reader opens the readout while the last-known report is stale and a Claude Code session in this workspace is live
- **THEN** the windows are refreshed through that session without a click

#### Scenario: No session is started unasked
- **WHEN** the reader opens the readout while the last-known report is stale and no Claude Code session is live
- **THEN** the stale figures are shown with their age
- **AND** no session is started until the reader activates the read control

#### Scenario: The touch keyboard hides the composer summary
- **WHEN** a rate-limit warning or rejection stands and a touch user has the software keyboard open
- **THEN** the composer summary is hidden while the keyboard is open, with no timeline row in its place
- **AND** it returns with the standing and its reset when the keyboard closes
