# chat-agents Specification

## Purpose

Define the multi-agent chat model: which coding agents a workspace offers,
how each agent's availability is reported and retried, how every
conversation is bound to the agent that owns it, and how one chat surface
presents conversations from different agents without privileging either.

## Requirements

### Requirement: A workspace offers a fixed set of chat agents
The workspace SHALL offer a server-determined set of chat agents and SHALL
identify each by a stable id and a human-readable name. Each agent SHALL
declare its own capabilities, and consumers SHALL take an agent's name and
controls from its declaration rather than from fixed copy. Agents' runtimes
SHALL be independent: one agent being unavailable, failing to start, or
crashing MUST NOT prevent conversations with another agent, and MUST NOT
affect non-chat capabilities of the workspace.

#### Scenario: Agents are listed with identity and capabilities
- **WHEN** a client asks a workspace for its chat status
- **THEN** the response identifies every offered agent by id and name
- **AND** states each agent's declared capabilities and availability independently

#### Scenario: One agent's outage does not block another
- **WHEN** one agent is not installed or fails to start
- **THEN** conversations with every other offered agent remain fully usable
- **AND** the unavailable agent reports an actionable unavailable state

#### Scenario: The offered agents and their order
- **WHEN** a client asks a workspace for its chat status
- **THEN** the agents are OpenCode, Claude Code, and Antigravity, in that order
- **AND** the agent picker lists them in that order
- **AND** OpenCode is the server's default agent

### Requirement: Every conversation belongs to exactly one agent
Every conversation SHALL be owned by exactly one agent, fixed at creation
for the conversation's lifetime. Conversation summaries, snapshots, and
lifecycle announcements SHALL carry the owning agent's id, and every
conversation mutation SHALL be routed to the owning agent. Conversation
identifiers from different agents MUST NOT collide, and a request that
addresses a conversation through the wrong agent SHALL be rejected rather
than served by another agent.

#### Scenario: A conversation keeps its agent for life
- **WHEN** a conversation created with one agent is later opened, prompted, or renamed
- **THEN** every operation reaches the agent that owns it
- **AND** the conversation's reported agent identity never changes

#### Scenario: Summaries identify their agent
- **WHEN** a client lists conversations or receives a conversation lifecycle announcement
- **THEN** each entry identifies its owning agent
- **AND** a client can present the agent without loading the conversation

### Requirement: Users choose an agent when starting a conversation
When multiple agents are offered, conversation creation SHALL allow agent choice before creation, with availability explained rather than hidden. A stable default SHALL support creation without a choice; existing conversations SHALL NOT require or offer agent choice.

#### Scenario: Creation defaults follow recent use before server preference
- **WHEN** a user starts a conversation without choosing an agent
- **THEN** the workspace SHALL default to the user's most recently used agent, then the server's default, so the user gets a working conversation

#### Scenario: Creation offers the available agents
- **WHEN** a user starts a new conversation in a workspace offering two agents
- **THEN** the user can choose which agent the conversation belongs to
- **AND** the conversation is created under the chosen agent

#### Scenario: A returning user keeps their preference
- **WHEN** a user who last conversed with a given agent starts another conversation without making a choice
- **THEN** the new conversation belongs to that same agent

#### Scenario: An unavailable agent is explained at creation
- **WHEN** a user starts a conversation while one offered agent is unavailable
- **THEN** the unavailable agent is shown with its unavailable state rather than omitted
- **AND** choosing it does not create a conversation

### Requirement: Per-agent availability is independently reported and retryable
Chat availability SHALL be reported per agent, with each agent's state,
version, and failure diagnostics attributed to that agent alone. A failed
agent startup SHALL be retryable without restarting the workspace and
without disturbing another agent's running conversations.

#### Scenario: Retry touches only the failed agent
- **WHEN** a user retries an agent whose startup failed while another agent has an active turn
- **THEN** the failed agent's runtime is restarted
- **AND** the other agent's active turn continues uninterrupted

### Requirement: Conversation inventory spans all offered agents
The workspace's conversation inventory SHALL include every agent's
top-level conversations for the workspace directory, merged into one list
in which each entry carries its owning agent. An agent whose runtime is
unavailable SHALL contribute the conversations it can enumerate or none,
and its outage MUST NOT hide or delay another agent's entries.

#### Scenario: The chooser presents both agents' conversations
- **WHEN** a workspace holds conversations owned by two different agents
- **THEN** the conversation chooser lists both agents' conversations
- **AND** each entry is attributable to its agent without opening it

#### Scenario: A failing agent does not empty the chooser
- **WHEN** one agent cannot enumerate its conversations
- **THEN** the other agent's conversations remain listed

### Requirement: One chat surface serves every agent
Agents SHALL share the timeline, composer, queue, configuration picker, interaction cards, and announcements. Differences SHALL arise only from declared capabilities and agent-specific timeline content; unsupported controls SHALL be normally absent, not errors.

#### Scenario: Capability declarations gate agent-specific controls and timeline presentation
- **WHEN** a conversation's agent-specific controls or timeline presentation are rendered
- **THEN** they SHALL appear only if its owning agent declares the underlying capability, with absence normal rather than erroneous for another agent
- **AND** queue steer delivery and pending Steer entries SHALL require `steering`, composer steer delivery SHALL require `steering` or `immediate-steering`, and Send now SHALL require `send-now`

#### Scenario: Capability differences change controls, not the surface
- **WHEN** a user switches between a conversation whose agent declares reversible history and one whose agent does not
- **THEN** the same chat surface presents both
- **AND** the undo controls appear only in the conversation whose agent declares them

#### Scenario: Steering appears only for an agent that declares it
- **WHEN** a user switches between a running OpenCode 2.x conversation and a running Claude Code conversation
- **THEN** the same composer and dock present both
- **AND** the steer delivery choice and Steer entries appear only in the OpenCode 2.x conversation
- **AND** busy submissions in the Claude Code conversation are queued as before

#### Scenario: Immediate steering changes delivery, not the surface
- **WHEN** a user switches between a running OpenCode 2.x conversation and a running Antigravity conversation
- **THEN** the same composer and dock present both, and both composers steer busy ordinary text
- **AND** pending Steer entries and their withdrawal actions appear only in the OpenCode 2.x conversation

### Requirement: Inventory changes ride the brokered stream
When a session is served through the hub, the merged conversation inventory's invalidation signal SHALL be delivered as the `inventory` topic of the hub's brokered live stream, and the chat surface MUST NOT open a separate connection for it. The signal SHALL keep its meaning — the client re-reads the authoritative inventory — and one agent's outage MUST NOT withhold the signal for another agent's changes.

#### Scenario: A new conversation appears without a dedicated connection
- **WHEN** a conversation is created in the workspace from another device
- **THEN** the chooser on a hub-served page updates from an `inventory` topic event
- **AND** the page holds no connection dedicated to inventory

### Requirement: Chat navigation remains responsive across agents

Claude Code and OpenCode SHALL share responsiveness and loading feedback. Returning to loaded Chat SHALL immediately display retained content and preserve user context; hidden Chat activity MUST NOT block Files, Preview, or Terminal.

#### Scenario: Returning to retained Chat preserves content and interaction state
- **WHEN** a previously loaded Chat surface is reopened
- **THEN** it SHALL show retained content without waiting for conversation-list refresh, optional catalogs, or a new transcript request
- **AND** required resynchronization SHALL retain content with an updating indication until current content is available
- **AND** drafts, pending attachments, expanded activity, and prior reading anchor SHALL remain, or latest output SHALL be followed if previously pinned

#### Scenario: Return while the network is slow
- **WHEN** an already loaded conversation is hidden behind another touch tab and the user returns while inventory reconciliation is delayed
- **THEN** the retained conversation is displayed without waiting for that request
- **AND** the user can interact with it or navigate away

#### Scenario: Output arrives while Chat is hidden
- **WHEN** a selected conversation produces output or requests input while another surface is visible
- **THEN** the visible surface remains interactive and chat attention indicators remain current
- **AND** returning to Chat presents the accumulated state without losing the draft or reading position

#### Scenario: Agent catalogs are delayed
- **WHEN** the user opens a conversation whose optional model, mode, or command catalog is delayed or unavailable
- **THEN** transcript loading and navigation proceed independently
- **AND** dependent controls communicate their own availability without applying another agent's catalog

### Requirement: Slow Chat reads expose their progress and recovery

Conversation opening, older-history loading, and read retries SHALL acknowledge immediately, expose accessible delayed progress, and provide finite documented deadlines and actionable read recovery. Feedback SHALL preserve retained content, reading position, and unrelated errors; retry MUST NOT repeat mutations.

#### Scenario: Reads expose progress through interactive completion
- **WHEN** a conversation opening, older-history loading or read retry starts, remains pending or completes
- **THEN** the action is acknowledged immediately, and if still pending after 200 milliseconds an accessible indication names the operation and remains at least 300 milliseconds once shown unless its surface is dismissed
- **AND** feedback MUST NOT shift reading position, erase retained content during refresh, or clear unrelated agent/connection errors
- **AND** reduced-motion users SHALL get the same state information without continuous animation
- **AND** completion SHALL mean content is available for interaction, not just received bytes

#### Scenario: Obsolete or failed reads lose feedback ownership without replaying writes
- **WHEN** navigation makes a read obsolete
- **THEN** it SHALL stop controlling feedback
- **WHEN** a read fails or exceeds its finite documented deadline
- **THEN** it SHALL give actionable timeout/failure feedback and read retry
- **AND** retry MUST NOT create a conversation, resend a prompt, or repeat any mutation

#### Scenario: Fast read avoids a progress flash
- **WHEN** a read completes before 200 milliseconds
- **THEN** the action is acknowledged without flashing a progress bar

#### Scenario: Slow read identifies the wait
- **WHEN** a read remains pending past 200 milliseconds
- **THEN** the surface identifies the pending operation and remains navigable

#### Scenario: Older history loads slowly
- **WHEN** an older-history request is delayed
- **THEN** the current timeline remains visible, its position stays stable, and the older-history control communicates loading

#### Scenario: Superseded request completes
- **WHEN** conversation A is loading, the user selects B, and A later completes or fails
- **THEN** A cannot replace B's content or settle B's loading indication

#### Scenario: Read times out
- **WHEN** a selected conversation read exceeds its deadline
- **THEN** loading ends with a timeout explanation and a retry action
- **AND** the draft and retained content are preserved

### Requirement: Long-chat improvements are verified without losing interaction behavior

Both agents' responsiveness SHALL be measured with equivalent short/long workloads and separate server/read and browser-presentation timing. Warm touch-tab return under the documented controlled profile SHALL meet p95 200 milliseconds without delayed requests determining the duration or losing completed content and interactions.

#### Scenario: Controlled responsiveness evidence covers each navigation workload
- **WHEN** responsiveness is validated for both agents
- **THEN** equivalent short/long workloads SHALL measure warm surface switching, cold opening, older-history loading, streaming, and resume separately
- **AND** evidence SHALL distinguish server/read from browser presentation duration and record browser, hardware, workload, and throttling settings
- **AND** documented controlled-profile warm touch-tab retained-content return SHALL meet p95 200 milliseconds, independent of delayed data requests

#### Scenario: Presentation optimization preserves loaded content functionality
- **WHEN** long-chat presentation is optimized
- **THEN** find over loaded history, copy, file links, accessible reading order, answerable requests, and stable scrolling SHALL remain
- **AND** completed content MUST NOT be silently dropped to reach the target

#### Scenario: Compare both agents under controlled load
- **WHEN** the same recorded workload and device profile are run against Claude Code and OpenCode
- **THEN** the validation report includes separate before/after timings and the warm-return result for each agent
- **AND** an improvement in one agent does not substitute for validating the other

#### Scenario: Find reaches older loaded content
- **WHEN** the user searches for text in an older loaded message whose presentation was deferred
- **THEN** find can locate and reveal that result in the correct conversation order
- **AND** the result's copy actions and file links remain usable

### Requirement: The conversation chooser groups conversations by the day of their last activity
The chooser SHALL group all agents' conversations alike by the reader's local day of agent-reported last activity, newest days and entries first. It SHALL use consistent day/time labels, handle future and undated activity, and relabel at local day rollover without changing selection.

#### Scenario: Dated chooser entries use local days and locale-independent numeric formats
- **WHEN** dated conversations are listed
- **THEN** headings SHALL be "Today", "Yesterday", or short weekday plus ISO `YYYY-MM-DD`, e.g. "Sun 2026-09-20", matching timeline day separators
- **AND** days/times SHALL use the reader's time zone; only weekday names MAY follow locale, never dates/times
- **AND** each entry SHALL show last-activity zero-padded 24-hour `HH:MM`, never AM/PM, after title and, in multi-agent workspaces, agent
- **AND** future last activity SHALL be read as now

#### Scenario: Undated activity and midnight rollover preserve chooser selection
- **WHEN** an agent supplies no usable time, including none or a placeholder before 2001
- **THEN** the conversation SHALL show no time and follow dated days under "Undated" if any are dated, otherwise without a heading
- **WHEN** the reader's local day changes with the chooser open
- **THEN** headings SHALL relabel without waiting for inventory changes
- **AND** grouping SHALL NOT change selection

#### Scenario: Conversations from different days are grouped
- **WHEN** a workspace holds conversations last active today, yesterday, and three days ago
- **THEN** the chooser shows the headings "Today", "Yesterday", and the short weekday and ISO date of three days ago, such as "Tue 2026-09-22", in that order
- **AND** each conversation is listed under the heading for the day of its last activity

#### Scenario: Both agents' conversations share the days
- **WHEN** an OpenCode conversation and a Claude Code conversation were both last active yesterday
- **THEN** both are listed under the one "Yesterday" heading, newest first
- **AND** each entry still names its agent

#### Scenario: Each entry shows its last-activity time
- **WHEN** a conversation was last active at 09:30 yesterday
- **THEN** its entry shows its title followed by 09:30, such as "Tick · OpenCode · 09:30"

#### Scenario: Entry times are 24-hour in every locale
- **WHEN** the reader's browser locale uses a 12-hour clock and a conversation was last active at 7:43 in the evening
- **THEN** its entry shows 19:43, never "7:43 PM"

#### Scenario: Activity moves a conversation to today
- **WHEN** a conversation listed under "Yesterday" gains new activity
- **THEN** once the inventory reflects it, the conversation is listed first under "Today"
- **AND** a day heading left with no conversations is removed

#### Scenario: A conversation with no usable time is undated
- **WHEN** an agent reports no last-activity time for a conversation while other conversations are dated
- **THEN** that conversation is listed after the dated days under "Undated" with no time shown

#### Scenario: Headings roll over at midnight
- **WHEN** the reader's local day changes while the chooser is shown
- **THEN** the heading that read "Today" reads "Yesterday" without any conversation changing

#### Scenario: The touch layout groups alike
- **WHEN** the chooser is opened in the touch layout
- **THEN** it shows the same day headings and entries as on desktop

### Requirement: Chat times are 24-hour and chat dates are ISO in every locale
Every agent's chat times SHALL use zero-padded 24-hour `HH:MM`, never AM/PM, in the reader's time zone regardless of locale. Dates SHALL follow short weekday with ISO `YYYY-MM-DD`, e.g. "Sun 2026-09-20 19:43"; only weekday names MAY follow locale.

#### Scenario: Every chat time-bearing surface uses the shared format
- **WHEN** chat shows a usage "as of", cost "since", scheduled-wakeup fire time in composer/list/timeline, timeline-item hover time, or shell-output completion time
- **THEN** it SHALL use the same reader-time-zone, zero-padded 24-hour time and, when shown, short-weekday/ISO date format for every agent

#### Scenario: The usage readout's time is 24-hour
- **WHEN** the reader's browser locale uses a 12-hour clock and the plan usage was read at 7:43 in the evening
- **THEN** the readout states "as of 19:43", never "7:43 PM"

#### Scenario: A scheduled wakeup's fire time is 24-hour
- **WHEN** a wakeup is scheduled to fire at 20:03 today, and another eight days from now at 09:00
- **THEN** the first is stated as "about 20:03" and the second with its weekday and ISO date, such as "about Mon 2026-10-05 09:00"

#### Scenario: A hover time states the date and 24-hour time
- **WHEN** the reader hovers a timeline item created at 19:43 on 20 September 2026
- **THEN** its hover text reads the short weekday, "2026-09-20", and "19:43", such as "Sun 2026-09-20 19:43"

### Requirement: An agent without a usable login says so
A running agent SHALL report usable-login availability independently of startup readiness. Missing login SHALL preserve selectable conversations, readable where the agent's own records allow it without the login (for Antigravity, only while `agy`'s transcript is available), and produce agent-specific login guidance and failure explanations, clearing after login without restart.

#### Scenario: Ready agents report login availability without startup failure
- **WHEN** a running agent reports availability
- **THEN** Claude Code SHALL report whether any login/key is effective; OpenCode SHALL report whether a provider is logged in or a no-login model is offered; Antigravity SHALL report whether `agy` accepts its cached login
- **AND** a ready agent lacking usable login SHALL remain ready with selectable conversations, readable as the requirement above allows, and SHALL NOT report startup failure
- **AND** new-conversation entry and that agent's composers SHALL name the agent and how to log in while login is missing

#### Scenario: Login failures and account changes update actionable feedback
- **WHEN** a turn fails due to missing, expired, or rejected login
- **THEN** it SHALL appear as login failure with the agent's own message as detail, not unexplained error
- **WHEN** Agent accounts reports change
- **THEN** login state SHALL be reread and missing-login state SHALL clear without restart once login is effective

#### Scenario: New Claude conversation without a login
- **WHEN** Claude Code is installed and ready but has no usable login and the user starts a Claude conversation
- **THEN** the chat states that Claude Code is not logged in and how to log in
- **AND** existing Claude conversations remain readable

#### Scenario: Expired login fails a turn
- **WHEN** a Claude turn fails with the agent's authentication error
- **THEN** the turn is presented as "Claude Code login failed" with the agent's message as detail and a way to log in

#### Scenario: OpenCode with no providers
- **WHEN** OpenCode is ready, no model provider is logged in, and no model that needs no login is offered
- **THEN** the model picker states that no provider is logged in and how to log in, instead of an empty list

#### Scenario: New Antigravity conversation without a login
- **WHEN** `agy` is installed but has no usable login and the user starts an Antigravity conversation, whether or not the page is Hub-served
- **THEN** the chat states that Antigravity is not logged in and says to run `agy` where UatuCode runs and sign in
- **AND** the guidance contains no link to the Hub's Agent accounts

#### Scenario: A login made outside UatuCode is picked up
- **WHEN** a user signs in through `agy` while an Antigravity login notice is shown
- **THEN** the next conversation listing, retry, or prompt for Antigravity rereads its login state
- **AND** the notice clears without restarting the workspace or reloading the page

#### Scenario: Login clears the notice
- **WHEN** a user logs in to the agent while its conversation is open
- **THEN** the notice disappears and the composer can send without reloading the page

### Requirement: Internal worker evidence read excludes transcript payloads

The workspace child SHALL expose a compact versioned authoritative worker-evidence read for one agent-qualified conversation through existing authenticated internal routing. It SHALL NOT expose ordinary conversation content or account dismissal marks and SHALL fail rather than return unsafe evidence; the Hub SHALL validate results before use.

#### Scenario: Compact worker proof requires complete validated source coverage
- **WHEN** internal worker evidence is read
- **THEN** complete current source coverage and launcher relationships SHALL be established before returning only exact worker identities, evidence signatures, and active/dismissible facts
- **AND** truncated, malformed, contradictory, changed, or over-capacity evidence SHALL fail rather than succeed
- **AND** the Hub SHALL validate version, selected conversation, completeness, bounds, and every evidence field before use

#### Scenario: Complete native history
- **WHEN** the provider supplies a complete current source containing a long transcript and large tool outputs
- **THEN** the internal read projects bounded worker facts from that source once without display-history pagination or output serialization

#### Scenario: Failed or truncated source
- **WHEN** the provider supplies only incomplete pages and complete coverage cannot be proven within the existing bounded fallback
- **THEN** the read reports unavailable instead of returning an empty or partial successful worker set

#### Scenario: Page-scoped provenance cannot be combined safely
- **WHEN** a fallback page carries association, origin, hidden-result, fallback, revert or accounting provenance without complete-source coverage
- **THEN** the read refuses that fallback rather than discarding provenance and authorizing a contradictory worker dismissal

#### Scenario: Contradictory duplicate worker source identities
- **WHEN** one current source contains conflicting lifecycle, occurrence or association facts for the same worker row or shared exact execution alias
- **THEN** the read refuses before normalization or deduplication can discard positive activity
- **AND** compatible duplicate observations and independently owned later recovery updates retain their established identity behavior

#### Scenario: Retained cache or missing recovery is weaker than current source
- **WHEN** a current source carries positive or nondismissible worker evidence but retained projection rows or empty/failed recovery carry weaker information
- **THEN** compact evidence preserves the current source evidence or fails unavailable
- **AND** no intermediate deduplication, weak supersession or late cache overwrite authorizes dismissal by discarding that evidence

#### Scenario: Shared exact aliases disagree on immutable occurrence facts
- **WHEN** rows sharing an exact execution alias disagree on known task, child, launcher, result or launch-reference facts
- **THEN** the read refuses even if their lifecycle signatures match
- **AND** unknown intermediate rows and alias-group bridges cannot erase prior known facts
- **AND** explicitly supported compatible legacy alias enrichment remains available

#### Scenario: Native canonical history enriches a call-scoped launcher key
- **WHEN** native history proves multiple launch calls share exact execution aliases and a larger canonical launcher/alias set fully contains an old call-scoped row
- **AND** both rows independently permit dismissal and the old row is running/unavailable without a result, request or end fact
- **AND** native parent/child scope, task-key recipes, launcher anchoring and known generation/launch-reference facts agree
- **THEN** compact evidence discards only that certified abstaining shadow before strict shared-alias cohort validation
- **AND** it does not discard positive or nondismissible activity, conflicting outcomes, same-row conflicts or missing supplemental coverage
- **AND** the projection grants no worker-completion or Stop authority

### Requirement: Recovered conversation publication preserves authority
Recovered conversation state SHALL be admitted as a coherent commit under current source and mutation ownership. A stale or superseded read MUST NOT overwrite newer native facts or advance delivery state. Controlling publication size MUST NOT weaken activity evidence, worker execution identity, or dismissal conflict checks.

#### Scenario: New native evidence arrives during a recovery read
- **WHEN** a recovery read overlaps a newer worker update or removal
- **THEN** recovery preserves the newer owned fact
- **AND** delivery cannot restore a removed execution or its mutation authority from stale source data

#### Scenario: Recovery loses ownership before commit
- **WHEN** a read's stream generation, projection, source coverage or mutation ownership is superseded before admission
- **THEN** that result cannot change conversation state or its stream cursor
- **AND** it cannot issue a resync on behalf of the superseded result

#### Scenario: Equivalent presentation has different private evidence
- **WHEN** a valid read refreshes private worker proof without changing effective displayed values
- **THEN** the proof is handled under existing authority rules
- **AND** avoiding redundant publication does not grant dismissal or activity authority absent from that proof

### Requirement: Bulk snapshot recovery converges on current conversation state
When bulk recovery requires a fresh snapshot, that snapshot SHALL represent the complete admitted state and its cursor. Reattaching from it SHALL resume later updates without regenerating invalidation solely because the same source is read again. Read recovery MUST NOT repeat mutations or discard retained drafts and reading position.

#### Scenario: Oversized recovery is followed by unchanged reads
- **WHEN** a client obtains the post-commit snapshot, reattaches, and three further reads return equivalent effective state
- **THEN** those unchanged reads cause no additional resync or unavailability
- **AND** a later native update is delivered and applied once in order

#### Scenario: A snapshot is requested during a bulk commit
- **WHEN** a snapshot or subscription is observed at a bulk publication boundary
- **THEN** it names either the complete prior state or the complete admitted state with the matching cursor
- **AND** it cannot expose a partially admitted batch as current

#### Scenario: A bulk commit cannot complete
- **WHEN** recovery preparation or admission fails
- **THEN** no partial recovery batch is announced as committed
- **AND** a subsequent valid recovery can proceed without stranded publication state

#### Scenario: Activity and private dismissals coexist with recovery
- **WHEN** a conversation with working tasks, terminal tasks, fresh activity and existing account-private dismissal marks recovers
- **THEN** their existing activity and dismissal eligibility rules remain unchanged
- **AND** recovery neither replays a dismissal mutation nor accepts a conflict merely because execution generation changed

### Requirement: Worker recovery retains consumed child-history authority through publication

For OpenCode outcomes without a parent report, recovery SHALL record each parent/child session's change counter before its first request and publish the outcome only if those counters are unchanged at publication. Any differing native observation SHALL advance that session's counter regardless of request order. A mismatch SHALL drop only that outcome and leave its row Unresolved, without retrying or failing the parent read. Explicit parent reports and activity recovery SHALL remain unaffected.

#### Scenario: A session changes before inferred-outcome publication
- **WHEN** an outcome without a parent report is ready to publish and a recorded parent or child counter has changed
- **THEN** only that outcome SHALL be omitted and its worker row SHALL remain Unresolved
- **AND** the change SHALL neither retry the outcome nor fail or restart the parent history read
- **AND** the fallback SHALL NOT inherit permission to save a dismissal from the discarded inference
- **AND** its public worker row SHALL retain `outcomeWithheld: true` as deny-only evidence until fresh authoritative terminal evidence replaces it

#### Scenario: Child terminal outcome is reverted during parent recovery
- **WHEN** parent recovery has consumed a child idle outcome and an observed native child revert removes it before publication
- **THEN** the changed child counter SHALL withhold that inferred outcome and leave its row Unresolved
- **AND** the mismatch SHALL NOT retry or fail the parent history read
- **AND** a subsequent independent fresh read SHALL reflect the child's current history

#### Scenario: A different observation arrives from an older or overlapping request
- **WHEN** any native history, session-record, inbox, active-inventory or SSE observation differs from its session's last known native state
- **THEN** that session's counter SHALL advance regardless of request ownership, start time or completion order
- **AND** an identical replay of already-known native state SHALL NOT advance the counter

#### Scenario: Child evidence changes while another conversation is read
- **WHEN** a child transcript changes during a recovery that does not depend on that child
- **THEN** the unrelated recovery retains its own source authority

#### Scenario: Explicit reports and activity remain independent
- **WHEN** a session counter changes while recovery has an explicit parent report or independently verified activity
- **THEN** the inferred-outcome counter rule SHALL NOT change that report's authority or activity recovery
- **AND** existing Stop, ownership and replay safeguards SHALL remain in effect

#### Scenario: A withheld outcome reaches an automatic recovery deadline
- **WHEN** a recovery publishes only counter-withheld outcomes with no independent inconclusive activity and no new external trigger
- **THEN** expiry of a recovery retry deadline SHALL NOT start another native read because those outcomes were withheld
- **AND** independently needed activity recovery and later external triggers SHALL retain their existing behavior

#### Scenario: An older inbox response follows newer cold activity
- **WHEN** an older inbox request returns different or overflowing evidence after a newer source has captured independently verified Working activity
- **THEN** the differing observation SHALL still advance the inferred-outcome session counter
- **AND** it SHALL NOT replace the newer activity baseline or revoke that source solely by arriving later
- **AND** genuinely newer activity counterproof SHALL retain its existing authority

### Requirement: Workers list dismissal does not depend on proving an unresolved execution

The Workers list SHALL keep verified Working and Needs your answer rows visible and SHALL keep Checking visible during its bounded status check unless the user has cleared that row from the current view. An ended-without-result or unresolved worker or shell row SHALL offer one Dismiss action; rows with a known final result SHALL be dismissed through the existing Dismiss finished action. Stop eligibility and fresh Stop authorization SHALL remain independent of list visibility and dismissal.

#### Scenario: No safe saved dismissal can be established
- **WHEN** the user dismisses an ended or unresolved row that lacks verified execution identity or has evidence barring a saved dismissal
- **THEN** the client SHALL clear that row from the current view without creating a saved mark or issuing a persisted dismissal write
- **AND** that clear SHALL NOT survive refresh or hide a different execution
- **AND** presentation-only changes to the same task and execution, such as Checking and its restore, SHALL NOT undo that clear

#### Scenario: An exact eligible execution can be saved
- **WHEN** the user dismisses a row with an exact execution identity that qualifies for saved dismissal
- **THEN** the existing saved dismissal path SHALL retain its verification, scope, and failure behavior
- **AND** a failed save SHALL NOT be reported as synced or silently replaced with a view-only clear

#### Scenario: Activity is verified after dismissal
- **WHEN** new evidence shows that dismissed work is Working or Needs your answer
- **THEN** the row SHALL be visible regardless of previous saved marks or view-only clears
- **AND** dismissal SHALL NOT change the underlying worker or shell, its result, or its Stop authority

### Requirement: Recovery verification preserves observed negative execution evidence

Seeded verification SHALL compare results, native report fields and activity with cold recovery of final native state, or require Unresolved. It MAY allow extra conservative warnings but SHALL NOT lose warnings required by final evidence. Separate checks SHALL reject unsupported Stop or dismissal and retain observed revocations. Witnesses SHALL derive from consumed native inputs or events, not published certainty or private ledgers. Parent reads SHALL meet a fixed attempt bound while streaming.

#### Scenario: Revert removes an already observed execution end
- **WHEN** consumed native execution evidence revoked Stop and a later revert removes that evidence from final history
- **THEN** an independent authority check SHALL retain that observed negative context separately from cold final-state recovery
- **AND** valid Working activity SHALL NOT restore Stop or be suppressed merely to equal an empty provider's certainty flag
- **AND** a control without the negative observation SHALL NOT inherit the revocation

#### Scenario: A publication is more cautious than cold recovery
- **WHEN** its result, native report fields and current activity match final recovery but its uncertainty warning is more conservative
- **THEN** verification MAY accept the extra warning without replaying prior reads or provider cache invalidations
- **AND** it SHALL still reject unsupported Stop, unsafe dismissal, lost required warnings or a noncanonical withholding-marker wire shape

#### Scenario: A history read shares or reuses a native load
- **WHEN** concurrent readers share native history or one reader reuses a cached array
- **THEN** its oracle witness SHALL identify the history actually consumed by that reader
- **AND** another request's ownership or a globally last-seen path SHALL NOT substitute different history into that witness

#### Scenario: Event normalization awaits native metadata
- **WHEN** an event operation waits for a metadata response
- **THEN** the ordering model SHALL allow independent native mutations, public observations and unrelated jobs to progress before that response completes
- **AND** preserving a synchronous prefix SHALL NOT serialize the entire asynchronous operation

#### Scenario: A failing ordering is reduced
- **WHEN** optional actions are deleted to produce a smaller representative
- **THEN** that final representative SHALL undergo its own strict replay before being labelled a replay match
- **AND** verification of the unreduced trace SHALL NOT be reported as verification of the reduced trace

### Requirement: Login guidance follows the agent's declared login
Each agent SHALL declare its own login command and whether the Hub manages its login. Login guidance SHALL link to that agent's entry in the Hub's Agent accounts only on a Hub-served page and only for an agent whose login the Hub manages. Otherwise the guidance SHALL name the agent's declared login command. Guidance MUST NOT link to Agent accounts for an agent that the Hub does not manage.

#### Scenario: A Hub-managed agent links to Agent accounts
- **WHEN** a Hub-served page shows login guidance for an agent whose login the Hub manages
- **THEN** the guidance links to that agent's entry in the Hub's Agent accounts

#### Scenario: An agent the Hub does not manage names its own command
- **WHEN** a Hub-served page shows login guidance for an agent whose login the Hub does not manage
- **THEN** the guidance names the agent's declared login command to run where UatuCode runs
- **AND** it contains no link to Agent accounts

#### Scenario: Outside a Hub every agent names its own command
- **WHEN** a workspace served outside a Hub shows login guidance for any agent
- **THEN** the guidance names that agent's declared login command

#### Scenario: The declaration is known before the agent starts
- **WHEN** a client reads chat status while an agent is idle, starting, ready, or unavailable
- **THEN** the agent's login command and whether the Hub manages its login are part of that agent's identity in the status

### Requirement: Startup and availability messages name their agent
A message that reports an agent's startup failure, restart, or incompatible version SHALL name the agent it belongs to. One agent's failure MUST NOT be reported under another agent's name. Copy that describes one agent's state or choices SHALL use that agent's declared name.

#### Scenario: A failed Claude Code start is not reported as OpenCode
- **WHEN** a Claude Code conversation cannot be served because its provider failed to start
- **THEN** the unavailable message names Claude Code
- **AND** it does not name OpenCode

#### Scenario: OpenCode's messages are unchanged
- **WHEN** OpenCode is restarting or its installed version is not compatible with chat
- **THEN** the messages read "OpenCode is restarting; chat will retry." and "The installed OpenCode version is not compatible with chat." as before

#### Scenario: The default-model label names the conversation's agent
- **WHEN** a conversation's agent declares models and no model is chosen or declared as default
- **THEN** the configuration summary reads "Let" followed by that agent's name and "choose"

### Requirement: An agent can declare immediate steering
An agent that takes a message into its running turn as soon as it is sent, but cannot withdraw or switch that message afterwards, SHALL declare `immediate-steering` and SHALL NOT declare `steering`. Its composer SHALL offer the same fixed steer and queue deliveries as a steering conversation, but a steer SHALL be handed to the agent at once and SHALL NOT wait in a pending state.

#### Scenario: Agents declare the steering capability that matches their delivery
- **WHEN** a client reads the agents' declarations
- **THEN** Antigravity declares `immediate-steering` and not `steering`
- **AND** OpenCode 2.x declares `steering` and not `immediate-steering`
- **AND** OpenCode 1.x and Claude Code declare neither

#### Scenario: Busy ordinary text steers at once
- **WHEN** a user taps Send, presses desktop Enter, or presses touch Ctrl/Command+Enter with ordinary text while an immediate-steering conversation is running
- **THEN** the message is handed to the agent at once as a steer
- **AND** the composer's busy guidance and Send's accessible name describe the action as steering, as in a steering conversation
- **AND** no pending or paused Steer entry appears in the dock

#### Scenario: Queuing still uses the workspace's held queue
- **WHEN** a user presses Alt/Option+Enter or completes the two-second Send hold while an immediate-steering conversation is running
- **THEN** the message is held in the workspace's queue and delivered when the turn ends
- **AND** the dock lists it as a queued entry with the usual edit and remove actions
- **AND** busy slash commands and drafts with attachments are queued, as in a steering conversation

#### Scenario: A delivered steer cannot be withdrawn
- **WHEN** an immediate steer has been handed to the agent
- **THEN** no switch to queue, edit, remove, or withdrawal retry is offered for it
- **AND** no paused-steers send action is offered after a cancellation, because nothing is left pending

#### Scenario: Send now keeps its rule for agents without steering
- **WHEN** an immediate-steering conversation that declares `send-now` has held messages
- **THEN** Send now is offered only while the held queue is dormant or the conversation is idle, as for any agent that declares `send-now` without `steering`
- **AND** a held message is not switched to a steer while the turn runs

### Requirement: An immediate steer appears once in the timeline
An immediate steer that the agent accepts SHALL appear in the timeline exactly once, as a user message where the agent took it, live and after reopening, once the steer is confirmed. Until then its draft SHALL show as sent and awaiting confirmation. A refused steer SHALL NOT appear and SHALL return to the composer with the agent's reason. A steer whose admission is unknown SHALL stay unconfirmed and SHALL NOT be resent automatically.

#### Scenario: A sent steer waits for its confirmation
- **WHEN** an immediate steer has been sent to the running turn and the agent has not yet answered its prompt
- **THEN** the steer's draft shows as sent and awaiting confirmation, with no user row in the timeline
- **AND** further messages can be submitted meanwhile

#### Scenario: An accepted steer is shown once
- **WHEN** the agent confirms an immediate steer, normally when the steer's own prompt answers
- **THEN** the timeline shows it as one user message where the agent took it, after the turn's content that came before
- **AND** the draft awaiting confirmation is settled by that row
- **AND** reopening the conversation shows that message once, at the same position

#### Scenario: A refused steer returns to the composer
- **WHEN** the agent refuses an immediate steer
- **THEN** no user message is added to the timeline
- **AND** the composer holds the steer's text and attachments again, with the agent's reason

#### Scenario: An unknown admission is kept, not resent
- **WHEN** the workspace cannot tell whether the agent accepted an immediate steer, for example because the agent's process ended while it was being sent
- **THEN** the steer is kept as an unconfirmed entry with its text and attachments
- **AND** it is not resent automatically

### Requirement: An immediate steer keeps the turn running
After an immediate steer is accepted, the conversation SHALL stay running until the turn that carries the steer ends. An end the agent reports for the part of the turn before the steer SHALL NOT count as a turn end. It SHALL NOT notify completion, start delivery of held messages, or mark workspace activity finished. Cancelling SHALL end the whole turn, including the steered part.

#### Scenario: The earlier part's end is not a turn end
- **WHEN** an agent reports that the part of the turn before an accepted immediate steer has ended, and then continues with the steer
- **THEN** the conversation stays running without a completion notification
- **AND** held messages stay held until the carried turn ends

#### Scenario: Cancel ends the steered turn
- **WHEN** a user cancels a running turn that carries an immediate steer
- **THEN** the whole turn ends as interrupted and the conversation accepts a new prompt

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
