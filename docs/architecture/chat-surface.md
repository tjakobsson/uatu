# Chat surface

The chat surface speaks one timeline model for every agent (`src/chat/types.ts`); each agent's provider normalizes its own wire format into it below the seam (`src/chat/provider.ts`). The kinds a conversation can hold:

| Item kind | What it is | Where it shows |
|---|---|---|
| `user_message`, `assistant_message` | The conversation. An `assistant_message` with empty markdown is a usage carrier (`usage:<id>`, one API call's occupancy), never a bubble. Claude Code streams text into a `message:stream:<api-message-id>:<block>` item that the completed block replaces. | Timeline |
| `reasoning` | The model's thinking, or recalled context when `label` is set ("Recalled from memory") | Activity row, groups |
| `tool`, `command`, `file_change` | What the agent did. A running tool carries `elapsedMs` from the agent's progress heartbeat; a shell tool's command is its subject. | Activity rows, groups |
| `permission`, `question` | Interactions the user must answer. A `question` with `source` is a tool-driven dialog or an MCP elicitation, answered through the same operations. The persistent-approval sentence on a permission card is the owning agent's own (`ChatAgent.permissionScopeNote`). | Cards |
| `task_progress` | The agent's todo list, one presentation updated in place | Pinned track |
| `background_task` | A task the agent runs in the background, updated in place from start to settling. Running ones are listed above the composer with a stop control and open for inspection; settled ones are rows. A `foreground` one is the run a typed command launched, listed with the subagents only. | Composer list, drill-down, timeline |
| `context_report` | The agent's own statement of window occupancy (total, max, categories, plan utilization). The meter uses the newest report or usage carrier since the last `context-compacted` notice. A finished native OpenCode step reporting zero tokens hides the reading. | Context meter |
| `context_window` | A limit-only observation, scoped by model and execution `contextKey`, with source and freshness. Replayed and recovered as data, never a row or an occupancy sample. | Context meter |
| `compaction` | Where the agent compacted its context, with before/after figures | Timeline marker |
| `turn_status`, `notice` | A turn's outcome; warnings and errors. A `notice.code` (`rate-limit-*`, `refusal-fallback`) drives the composer's badge. `context-compacted` clears the OpenCode meter until the next usage report and preserves earlier costs. `login-failed` marks a turn that failed on the agent's login and renders with the way to log in; `reauthenticating` is the one item an agent occupies while it signs in again. | Timeline, composer |

**Pending interactions**

OpenCode holds its permission and question requests on its own server, and its providers relay replies and lists to it. An agent that asks through a callback it waits on instead (Claude Code's `canUseTool`, `onElicitation` and `onUserDialog`) leaves the provider to hold the request. `PendingInteractions` (`src/chat/pending-interactions.ts`) does that for any provider. Antigravity's ACP permission requests use it the same way. `await` registers a request, emits `interaction.requested` and resolves with the agent's result. A request settles once: by the user's answer, by its cancellation trigger, or by `abandon(conversationId, reason)`. The trigger is an `AbortSignal` or a subscribe function that returns an unsubscribe. It is observed only after registration, so a trigger that has already fired (an aborted signal, or a subscribe function returning `"cancelled"`) settles the request at once, and that request is never announced. An unanswered end emits `interaction.abandoned` with the card resolved as rejected. An answer emits nothing, because the adapter publishes the resolutions it brokered. A request registered again under the same key (a redelivery) supersedes the original, newest wins: once the new request is announced, the original settles quietly through its own abandoned result and emits nothing, because an abandoned card would reject the id the new request shows. Requests are keyed by conversation, kind and request id, and the holder's operations are serialized: a mutating call that agent code makes back into the holder mid-operation (from a mapper, an unsubscribe or a subscribe function) runs after that operation, before it returns, while reads (`require`, `list`) answer at once from the current state. Replies go through `answer(conversationId, requestId, kind, map)`, which claims the request, calls the agent's mapping inside the operation, and returns a promise for that answer's own outcome; a mapping that refuses the answer leaves the request pending and rejects that promise. When no such request is pending, `require` throws `no pending <kind> <id> for this conversation` and `answer` returns a promise rejected with it (`tryAnswer` reports the same outcome synchronously, for a reply that must know it in the same turn); the adapter's `requirePending` guard runs first. `list(kind)` serves reconnect recovery, every conversation's requests at once. Cards must be plain data (plain objects and arrays of strings, numbers, booleans and null, with no accessors at any depth); registration copies a card while checking it, refuses anything else, and the holder reads only its private copy afterwards. Callers get fresh copies, and `require` and answer mappers get a fresh frozen handle, never the holder's own state. It carries each request's agent-specific detail without reading it. Claude Code's detail is the tool input, its permission suggestions and the answer and rejection mappings, and the Claude Code provider keeps the rest: building the cards, the allow and deny results, the session-scoped "always" filter, and plan approval with its mode switch after the request settles. Cleanup is per session: each session records the registrations it made (by token), and its retirement, end or failure, a revert's close, and workspace shutdown abandon only those, so when two queries for one conversation race, another running query's cards stay answerable. A provider's `events()` stream reads from a `PushQueue` (`src/chat/push-queue.ts`). An aborted subscriber only detaches its reads, so the supervised pump's next subscription keeps every event pushed meanwhile; dispose alone closes the queue. Claude Code's prompt input is one too: `offer` reports whether a read took a value before the queue closed, which is how a revert's replacement, or a prompt during the shutdown grace, is acknowledged only once the SDK has taken it.

**Image-capture liveness**

Image capture needs to know whether a reply's text is final and whether its turn can still create a missing file. Each normalizer answers with agent-neutral, in-process Symbol annotations from `src/chat/turn-liveness.ts`. They survive spreads and are dropped by JSON, so none is on the wire. Shared code (`agents.ts`, `adapter.ts`) reads only these:

- `CHAT_TEXT_SEAL` on a reply: `"ended"` for an explicit text end (OpenCode; Antigravity when the next non-text update or the prompt's end seals a reply), `"completion"` when the reply's `completedAt` seals its text but not its turn (Claude Code text blocks). A reply with neither never treats a completion time as sealing its text.
- `CHAT_TURN` on a reply: a sealable turn token. A `provisional` token (`provisionalTurn()`, Claude Code's and Antigravity's live turns) may be closed by its producer ahead of queued frames, so ordered projection ignores that and waits for the in-order status. An `authoritative` token (`executionEvidence()`, OpenCode 2.x stored execution boundaries and Antigravity's replayed rows) is adopted from stored rows in either direction, and ignored on ordered `apply`. Without a token the reply is live while the conversation streams, unless it has a completion time that is not text-only.
- `CHAT_TURN_CONTINUES` on a failed status that is not a repeat: the failure does not end the turn, so it seals no reply and finalizes no capture. OpenCode writes it on a retryable failed step; on any other status it is ignored. `CHAT_STATUS_REPEAT` on a completed status: it restates one already ordered (a 1.x idle alias), so it neither seals a newer turn's replies nor finalizes their captures; on any other status it is ignored. It scopes visual liveness only: the public status still reaches the adapter's lifecycle handling (live-turn tracking, settlement, held-message delivery), as at base.

The liveness contract is an obligation on each normalizer, checked by its conformance test (`tests/fixtures/liveness-conformance.ts`):

1. Reply facts (the text seal with the `completedAt` it relies on, and the turn token) change only on an item upsert or the item that creates a row, never on a later text update (which may carry only the row's own token object); a producer closes a shared token in place only at a turn boundary (a terminal status or a turn footer). A footer closes only the producer's token, and so snapshot and transcript evidence; the live projection keeps its own frozen copy, which only an ordered terminal status seals, so every agent must emit an ordered terminal status to end a turn for live subscribers.
2. A reply carries one token kind for life: provisional (live producer turns) or authoritative (stored history rows only), never both, and no live item carries an authoritative token. This is a normalizer obligation only; how the adapter handles a reply that mixes kinds is out of contract and unspecified (it keeps base behaviour), and nothing may rely on it.
3. A status is a repeat or a continuation, never both; the repeat flag appears only on a completed status, and the continues flag only on a failed one.

The projection applies these rules after the update coalescer merges a window: within one window a later text update's item is merged over the buffered one by the projection's own sparse rule (`withRetainedReplyFacts` in `turn-liveness.ts`), so facts it carries reach a row that window creates and facts it omits keep the buffered values; an upsert for the row buffered in between is a barrier for reply facts only (text seal, `completedAt`, turn token): the later item still replaces the earlier one as at base, keeping the earlier entry's facts or none. That is the coalescer's whole guarantee; two inherited orderings still depend on the window: consecutive upserts for a row in one window fold together, so a text delta between them sees the later upsert's facts (Claude Code's block start, delta and block stop in one window publish the row already completed), and a later text still merges into the earlier entry across an upsert. Outside the contract the adapter deterministically ignores, never throwing, exactly these: a text update's facts for an existing row; an authoritative token on ordered `apply` input (treated as no token); an open provisional or unannotated row reopening a closed provisional token; a `CHAT_STATUS_REPEAT` flag on any status other than completed (stripped, the status processed normally); and `CHAT_TURN_CONTINUES` on any status other than failed, a completed repeat included (stripped, the status or repeat applies as usual). The flag invalid for a status is dropped first, then the other is evaluated: on `failed` the repeat flag is dropped and `CHAT_TURN_CONTINUES` is honoured (so both flags keep the turn live, the repeat flag alone ends it); on `completed` the continues flag is dropped and the repeat applies; on `interrupted` both are dropped. Mixing token kinds on one reply is not on that list and not accepted either: its handling is unspecified (rule 2). Every other input is within the contract.

The projection in `src/chat/adapter/conversation-projection.ts` is the only place that freezes, copies, seals, preserves or compares tokens: snapshots capture a frozen copy with their text and cursor, ordered terminal statuses replace open rows with closed ones (statuses apply in the order they arrive: under a staged native revert, a flush deferred to a covered history read holds the coalescer's flush chain until the read ends, so the rows queued behind it wait for the read, which covers them, while a status arriving meanwhile goes ahead in a flush of its own (`statusesAhead`), and one already queued behind the flush when its read began goes ahead then; no status waits behind a read or applies after a rewrite that commits later, and a rewrite's discard drops only the waiting rows; once a covered read has committed a replacement or the unstaged view (by replacement or recovery), the older read no longer covers what arrives, so later statuses wait in arrival order behind the rows that arrived first), an open provisional or unannotated row never reopens a closed provisional token at any entry point, and covered-history recovery stages an equal-JSON row only when its turn token appears or changes open/closed state (same kind); a staged row is merged over the projected one (as every sparse merge is, with a token, text seal or `completedAt` written as an explicit undefined counting as absent), so facts it carries (a text seal included) replace the projected ones and facts it omits (such as a text seal seen live) are kept, while a text-seal-only change is returned by that read but not staged. It also derives `CHAT_REPEAT_CONTINUES`, the continuation a repeat leaves on a turn that was still live, as its own state, for a completed status, in the live stream and in the snapshots a reloading client reads. Inherited from base: background reconciliation can end that continuation, since the `background` status reported for a still-running worker is not live. `isVisualTurnLive` reads `CHAT_TURN_CONTINUES` and that continuation, never the repeat flag, so an idle alias after a genuine end does not make the turn live again. The live subscription router keeps a capture it has finished; a later row with open evidence does not reopen it. Capture identity is agent-neutral (`src/chat/visual-identity.ts`): admission is shared per `<agentId>:message:<id>`, and `CHAT_TEXT_BLOCKS` makes a capture relative to its native text block. Stored captures are keyed by hashes of these strings, so a shipped agent's identities never change.

**Composer ownership**

The [Composer](../../GLOSSARY.md) workflow lives in `src/chat/composer.ts`.
Its browser-facing interface covers editing, attachment intake, submission,
pending-message actions, side questions and reversible history. Private workflows
own capture/restoration, upload draining, attachment reservations and preview
lifetimes, request identity, action locks, operation-scoped uncertainty, and
history results awaiting a successful refresh. Pending actions capture the
initiating agent's steering eligibility before dispatch, so selecting another
agent cannot change how a late transport failure is classified.

`ui.ts` retains rendering, dialogs, focus, scrolling, keyboard/hold gestures and
conversation selection. Its adapters supply conversation facts, draft storage,
the existing transport and presentation updates. A confirmation carries a
one-shot continuation that rechecks the selected conversation and current target
before dispatch; showing or cancelling the dialog remains presentation work.

There is one authoritative browser conversation projection. The UI installs
snapshots and applies stream events through the existing projection functions,
feeding committed evidence synchronously to Composer. Composer uses that same
projection for response echoes and uncertainty reconciliation; it keeps operation
evidence, not another queue or transcript. Server admission, native delivery,
receipt scope and authentication remain behind the existing transport/provider
seams, with no new route or wire contract.

Draft outcomes remain operation-specific: a refused ordinary send restores its
captured text ahead of newer edits; uncertain admission does not restore a
resendable draft; pending Edit transfers input only after confirmed removal;
successful history restoration replaces that conversation's draft and attachments.
Uploaded server bytes are not deleted when browser previews are released.
`pagehide` flushes draft storage but does not dispose Composer or replay work.

A draft also holds quote attachments: the preview's marked quotes, added through
`chat/draft-insert.ts` and kept by the drafts adapter beside the draft text (in
the chat presentation state, so they survive a reload as the text does; staged
images stay in memory). On send, Composer checks the 64 KiB prompt limit and
sends one plain-text prompt, the typed text followed by each quote
(`quotedPrompt` in `preview/quote.ts`), so agents need no quote support. The
wire and the agents' histories keep only that text, so every path that turns a
sent prompt back into a draft (refused send, refused steer, pending Edit,
history restoration) and the timeline's user, pending and queued rows read the
quotes back with `splitQuotedPrompt`, the parser beside the formatter;
`chat/quote-chip.ts` renders them as chips that open the quote read-only.

`composer.test.ts` exercises the interface without a DOM using deferred transport
results, committed-event evidence and tracked preview resources. Existing UI and
browser tests retain coverage of presentation, focus, gestures and scroll behavior.

Claude context-window discovery is independent of occupancy. A query asks for
`getContextUsage({ detail: "summary" })` before its first prompt. Prompt delivery
waits at most two seconds; an eligible late answer can correct the window while
the turn runs. The provider rejects replies from superseded query, selection,
or account contexts. It retains bounded `context_window` records for snapshot
recovery, and attaches the same `contextKey` to the usage they describe. A newer
session observation can increase or decrease a limit. Known fallback values are
estimates; unknown model ids have no invented 200k limit. Cached observations
retain their requested selection, resolved model, and known catalog resolution.
Unset and explicit default selections share a cache identity; known alias or
variant changes prevent reuse. A fresh answer or usage naming another model
supersedes the cached default. Transient discovery
failures get bounded retries. Each logical read races its SDK request against
a deadline and invalidation signal, releasing the in-flight slot even if the
SDK never answers. Abandoned replies cannot publish or clear a newer read.
If prompt admission rolls back a staged model, it also restores the previous
window binding and restarts discovery after restoring the live controls.
Turn-end and on-demand reports take over pending discovery. If a current
report cannot confirm a window and work keeps the query alive, discovery
resumes with its remaining summary retry budget, rather than starting over.
Account changes during startup trigger revalidation before delivery within
the same total startup wait budget. Changes after delivery also reset and
restart discovery for queries held by a turn, background work, or wakeups.
`UATU_DEBUG=1` logs the model ids, phase,
source, epoch, and outcome of discovery without prompt or credential payloads.
Catalog walks retain their ownership handle through query cleanup. An obsolete
walk closes its own query but cannot release a replacement's handle or alter
its retry schedule; callers waiting for settled windows follow replacements.
Retry records are pruned against the currently offered selection/resolution
keys before deciding or scheduling a probe. This includes "More models" and
preserves the separate unpinned-default retry. Removed rows and late failures
from an obsolete catalog cannot leave an expired retry reopening probes.

Catalog discoveries advance an agent-scoped revision carried by the existing
inventory stream's optional `catalogs` map. Browsers refresh the changed agent's
banked models and repaint the meter without opening the picker. The Hub retains
the latest inventory payload for joining and reconnecting pages, including
those reusing a lingering upstream. A reopened child upstream starts with no
retained payload, so old catalog revisions cannot cross into its new epoch.
The browser keeps revisions received before initial catalog loading as pending.
Once the catalog is banked, it catches up automatically and acknowledges the
revision only after a successful current refresh. Duplicate in-flight revisions
are coalesced; newer revisions can supersede older reads through `LatestRefresh`.
Matching ticks received during a refresh retain one queued retry if that
attempt fails. Every refresh owns this demand, including reconnect and picker
reads. Success consumes it, and a failed retry needs a new invalidation to run
again; an obsolete read cannot restart work over its replacement.
The paint key
includes limit and provenance, so an unchanged usage item does not hide a
correction. The readout labels estimated and cached limits; with no usable limit
it shows tokens used and explains that the limit is unavailable. Explicit
compaction boundaries and separately reported model capacity keep their own
labels. Neither a summary discovery nor a catalog refresh replaces occupancy.

Conversation status is `idle`, `sending`, `running`, `completed`, `interrupted`, `failed`, plus four named states: `retrying` and `compacting` are live-turn states (the composer offers Cancel, a new prompt is held), `background` means no turn is running but the agent still holds live background work (prompting is possible), and `scheduled` means nothing runs but the agent's session holds future turns it scheduled for itself (prompting is possible; the composer lists the wakeups with a release). `isLiveConversationStatus()` in `types.ts` is the one rule for which statuses are live.

Send stays a labelled submit button while busy for every agent; only the
separate Stop button cancels. There is no Send dropdown, delivery selector or
immediate Queue draft menu action. Tapping Send and desktop Enter steer ordinary
busy text. Touch Enter inserts a newline, Ctrl/Command+Enter steers, and
Option/Alt+Enter queues when the steering choice is available. Legacy saved
delivery defaults are ignored without deleting browser settings.
Submission controls have at least 44px targets and 8px gaps. The compact composer
keeps its inline controls and distinct Send/Stop actions across turn changes.
Raw-touch hit checking suppresses gap taps that a mobile browser might snap
onto a nearby action. Stop remains disabled in place while idle.

Send's accessible name identifies busy delivery and describes hold-to-queue.
Its dedicated fill token keeps white text above 4.5:1 contrast in both themes.
Touch composer and dock actions preserve focus through `mousedown`, not cancelled touch
`pointerdown` for native clicks (which suppresses activation in WebKit). The
explicit hold controller instead owns pointer activation: quick release steers,
release before 500ms steers once, release during the following two-second countdown
cancels, and a 2500ms continuous hold queues once. It
validates draft/configuration/selection/attachment identity and active locks on
every frame and timer, including fixed target geometry, cancels on visibility/blur/capture/drag/Escape, and consumes
the later click. After silent arming, the pointer-transparent envelope appears
104px above Send (bounded by viewport space) and stays fixed while its green fill
rises. It does not move the hit target. Enter/assistive clicks need no hold;
holding Space on focused Send uses the same controller, and message-field
Alt+Enter retains the immediate alternate delivery shortcut. `QueueDiscovery`
shows the device-local learning hint for an eligible ordinary-text draft while
working, then hides it after an accepted hold queues a pending message. Storage
failure falls back to page-local learning; neither helper changes the public
delivery API or owns provider admission.
Touch keeps Attach and the original configuration picker trigger inline, with
real mode/model/effort and `contextReadout` occupancy; context breakdown and
less-used actions remain in header options.

The V2-only `side-generation` capability routes `/btw` through the authenticated,
closed-body `/aside` action to native `session.generate`, outside the admission
lane and shared mutation receipts. The pinned 2.0.29 flow previews context and
makes one model-generation call without executing its advertised tool executor;
installed plugin hooks still run. No prompt, history write, parent interrupt or
background call is substituted. Answers and failed questions remain bounded
page-local state, opened deliberately without completion-time focus theft.
The transcript-edge side notice is separate from composer feedback. Its bounded
visual-viewport reader uses `renderChatMarkdown` and the normal sanitizer, with
local horizontal table/code scrolling and native modal focus/Escape behavior.
Side answers also use normal chat's `decorateFileLinks` and shared item-interaction
wiring, with a current-reader/conversation guard. The file action resolves against
current watched roots, closes the reader before normal preview navigation and
does not return focus over that preview. No separate URL resolver or root-relative
navigation is introduced; external-link sanitization and behavior remain shared.
Concurrent side requests are guarded per conversation; failures preserve newer
drafts exactly, and reconnect never replays inference. V1/Claude and pending
attachments are refused rather than falling through to ordinary admission.

While a revert is
staged, the dock keeps the count-only steer replacement warning visibly above
its entries, rather than announcing it only to assistive technology. Entering
that warning state reveals the dock's top once, including when it was already
scrolled; subsequent updates preserve the reader's own scrolling.
A steer that wakes an idle/interrupted conversation marks admission as
sending/running before releasing the admission lane; clearing the revert
must not drain the held queue before the provider's running event arrives.

**Pending messages are one Dock with two owners** (`opencode-v2-steering`). The
Dock is a conversation's one ordered list of pending messages: steers waiting in
the agent's inbox first, then the queued messages Uatu holds, in submission
order. `src/chat/adapter/dock.ts` owns both halves, the steer lifecycle, held
delivery and immediate steering. The coordinator in `src/chat/adapter.ts` lends
it the admission lane, dispatch, projections, configuration, receipts and
reversible history's paused-delivery predicate, and reports status changes,
dispatch, Stop and conversation removal to it. Removal (deleted, or out of the
workspace) clears the conversation's admission fences, settlement marker and
refusal notices; projection eviction clears nothing, so settlement markers
survive it within a bounded retention. Busy prompts are either queued messages
Uatu holds or, on OpenCode 2.x, steers sent to the native inbox with
`resume: true`. Queued messages deliver in submission order, one per completed
turn, under their frozen model/mode/variant; skills, commands and `/reload`
always take that path. Steers use session configuration at delivery, avoiding
mid-turn retargeting. The Dock tracks pending user steers from inbox
pending/settled/delivery updates and replaces them from `inbox.list` on
attach/reconnect. Only native delivery puts a steer in the transcript. One bound
covers the whole Dock: 20 messages / 256 KiB, with steers listed before the
queued messages.

An agent declaring `immediate-steering` instead of `steering`
(`add-antigravity-chat` D9) has no inbox and no Steer entries. A busy steer goes
straight to `provider.prompt` with `delivery: "steer"` and no configuration,
under the steer admission bound. A provider that knows the outcome at once
answers it there: acceptance puts the user row in, and any rejection other
than `OperationOutcomeUnknownError` is a definite refusal (`SteerRefusedError`,
answered as a 409 `steer-refused` carrying the agent's reason) that publishes
nothing, so the composer restores the draft. A provider that learns the
outcome later (Antigravity, whose steer is confirmed only by its own prompt's
answer) returns a confirmation promise: the Dock answers the client
`awaitingConfirmation` and frees the admission lane at once, and the client
keeps the steer as an unconfirmed draft. When the confirmation settles,
acceptance puts the row in, carrying the request id, which settles the draft;
a refusal upserts the notice `notice:steer-refused:<requestId>` (code
`steer-refused`, the agent's reason as its message), which returns the draft
to the composer; an unknown outcome, and a confirmation that fails, leaves the
draft unconfirmed. An admission
that answers after the steer admission bound goes through the same
settlement. The composer keeps refusals it has seen until the draft they name
is settled, so a refusal before the receipt, or one read from history when
the conversation is shown again, still restores the draft. It also remembers
each request whose row it has seen, so a confirmed steer stays settled
whether its row comes before or after the receipt, and when a reopen's newest
page no longer holds that row. Nothing is ever resent. Removing the
conversation (deleted, or out of the workspace) retires its steers: one not
yet handed to the agent is never sent and answers 404 `conversation not
found`, and an outcome arriving later settles nothing. The provider reports the turn's end once, after the steered
part, so held messages still wait for the carried turn.

Paused held messages reflect dormancy/revert. Pending steers stay paused after
an idle/interrupted/completed transition until a later wake supersedes it.
Settlement identity, not wall time, fences delayed wake acknowledgements.
Cancel never resumes; confirmed or ambiguous Stop application retains dormancy.
One dock-header `Send N paused steers now` action calls `interrupt({resume:true})`
to wake every paused steer. Sending a held message now on a steering agent also
wakes paused steers, explicitly named and confirmed in-app; the rest of a
dormant held queue stays dormant. Claude's `send-now` dispatches the selected
held entry under its frozen configuration while nothing runs. Withdrawing a
steer waits for cancellation settlement because native missing/delivered cancel
also answers 204; delivered produces `steer-already-delivered`/409 and a neutral
notice. A bounded silent timeout resolves through inbox/history evidence.

The dock has sticky delivery counts, leading delivery/Paused badges, plain
timing labels, and an overflow-only bottom fade within a roughly 40%-height
scroll budget. Touch pending-message actions use the approved 32px minimum
height with 8px gaps; batch Send and worker Stop retain 44px minimum heights.
Fine-pointer desktop uses 32px pending and batch actions and 28px worker Stop.
Active/unknown worker Inspect has a 44px minimum height (28px in the wide
fine-pointer desktop layout); settled rows retain compact inspection density
with the existing narrow-width fallback. Accessible
action names quote the message, with silent success and visible focus rings.
Duplicate text and image-only entries gain client-local `pending message N`
discriminators retained while pending across reorder, switches and sibling
removal. Errors and unknown results remain readable; successful send/dock and
automatic-background receipts do not create confirmation notices.
Desktop Enter steers and Alt+Enter queues; no delivery-default setting remains. Undo replacements
steer, with a count-only warning explaining older paused steers deliver together.

Touch work tracks share `#chat-work-dock`, bounded by `--chat-visual-height`
(35%, 25% on tablets; 24% while editing without a software keyboard), with
independent Workers/Pending content scrollers separate from the transcript.
Desktop queue height uses 40% of the measured panel height, not a fixed rem
estimate of the viewport.
Expanded fine-pointer desktop cards instead share the measured remaining space:
the transcript prefers half, bounded to 200–420px. Measured work/action floors
and short-window emergency behavior still take precedence. Comfortable/touch
allocation is unchanged; cards retain independent scrolling and visible headers.
Short visual bands compact the header/composer; keyboard/short-landscape mode
keeps both cards available with compact chrome. The outer surface normally
cannot scroll; only physically insufficient bands allow native scrolling to
keep minimum action targets reachable. Viewport corrections preserve that
exception's reader/focus reveal and reset the offset when it ends.
Hardware-keyboard editing retains the bottom safe inset without doubling it
under a software keyboard. Touch Stop parent with worker records confirms its
scope; detached workers remain running. Expanded work tracks hide the prompt rail so
it cannot cover Stop targets. Transcript anchoring remains with its coordinated
scroll owner; sending a prompt and remote dock growth preserve a paused reader's
anchor rather than requesting latest. Deliberate downward arrival within 48 CSS
pixels of the bottom (including the boundary), or the latest-content control,
resumes timeline following. Upward input still pauses immediately; restoration,
layout clamps and unchanged scroll echoes do not impersonate reader arrival.
Shell output keeps its independent approximately-bottom resumption policy.
Dock growth reserves its final bounded height and reveals the added area over
160ms; reduced motion applies it immediately. Reserving layout avoids racing
animated scroll clamps with prompt echo removal; the coordinated scroll owner
preserves transcript position across the single geometry change.

**History pages and positions.** A provider answers `listMessages` with one bounded page ending at a *history position* (`src/chat/history-position.ts`): the number of timeline rows (OpenCode: messages) before the page, plus a fingerprint of the row ids before it (OpenCode: each message with the rows it yields). A conversation's timeline only grows at its end or updates rows in place, so a position stays valid while the agent works; only a removed, added or replaced row before it (a truncated or replaced transcript, a revert, a part dropped from an earlier message) makes the older-page cursor answer 409, and the client then refreshes. Beside the page the provider hands named conversation-wide facts (`facts.launchers`, `facts.pricedCarriers`, `facts.compactions` (completed-compaction notices, so a price carried from an older page cannot bring back a pre-compaction context reading), `facts.backgroundTasks`, and `facts.item(id)`, a lookup of any visible row); the whole visible timeline crosses the seam only when a read asks for it (`timeline: true`). The adapter asks in these places: the history reader (`src/chat/adapter/history-reader.ts`) for worker evidence, covered replacement, and covered OpenCode 2.x reads while a revert may change which rows are visible; the Dock for background reconciliation; the coordinator for title repair; and worker accounting for accounting reconstruction.

**Claude transcript index.** Claude history is read through `src/chat/claude/transcript-index.ts`, one index per conversation (session or subagent transcript). The index remembers the byte offset it has consumed, an incomplete last line it already read, the file's device, inode, size and times, its first 64 bytes, and the 64 bytes before the offset. A read whose stat shows nothing changed does no I/O; otherwise it parses and normalizes only the bytes after what it holds (8 MiB chunks; a partial last line waits in memory for its newline unless it is already a whole JSON object, which is then consumed and admitted by the same line parser as a complete line). It rebuilds from byte 0 when the file shrank, was replaced, changed times at the same size, or no longer begins or continues with the bytes it read. A staged revert boundary and model attribution do not rebuild it: the index normalizes the whole file with the model ids the transcript names, and a view (`transcript-view.ts`) applies both when it is read. For each reversible turn the index records how long the timeline and its accounting were when the turn began, and it keeps the version of a row that a later turn replaced in place (a tool result completing an earlier turn's tool row), so a view that ends at a boundary shows each row as it stood there. Undo, redo and restore therefore read and normalize nothing. Normalization upserts through an id→position map, so rows keep their first position and positions stay stable. The rows themselves are not kept as objects: each version of a row, each prompt and each message's accounting is an encoded record in a log (`transcript-rows.ts`), and the index holds tables of numbers over it (per position its record, turn count, prefix fingerprint and id hash; `transcript-ids.ts` finds a row by id and compares the id of the row it reads). The log's newest 16 MiB stay in memory; older blocks move to a file below `$XDG_STATE_HOME/uatu/claude-transcript-rows` (default `~/.local/state`), so only a large conversation writes one. That directory is 0700 and the file is 0600 and unlinked as soon as it is open; if it cannot be written, the rows stay in memory and a warning says so. A page reads its own records, and up to 4 MiB of decoded rows are kept for repeated reads. History pages, subagent launcher rows, the reversible turns behind undo/revert, paused crons, and a finished subagent's session timestamps all come from that one pass. A read reflects the file up to the size it found; it never waits for the writer to pause. Concurrent reads share one catch-up. Reading, line splitting, `JSON.parse`, entry validation and normalization run in one shared Bun Worker (`transcript-scan.ts`, entry `transcript-scan-worker.ts`). The worker keeps, per reading, the state those carry from one append to the next (`transcript-reader.ts`: the normalizer, the cron fold, the turn tokens); the index opens a reading, scans one range at a time into it and releases it when the index is rebuilt, trimmed, forgotten or disposed. For a scan the index hands over the descriptor it already opened and checked (threads share descriptors). The worker posts batches of at most 1 MiB of complete lines (a single longer line is a batch of its own), each as one transferred buffer of encoded records with what the tables need, its end offset and its edge bytes; the main thread only appends the bytes and fills the tables. Entries are not posted because the garbage of cloning them to the main thread pushed peak RSS to 590–950 MiB on 1–3 GiB transcripts, over the ceiling of 512 MiB per workspace session. The worker runs a full collection of its own heap after every 64 MiB read. It keeps at most two of a scan's batches unacknowledged, and the index acknowledges a batch only after a turn of the event loop, so other work runs at least once per two batches; when the index cannot apply a batch it cancels the scan instead of acknowledging, the worker stops reading, and the read fails once the worker confirms it is done with the descriptor. A failed read leaves no reading behind. A turn's replies share one turn token by identity: in the log it is a number, the main thread holds one object per number, and the worker reports the numbers whose turn ended, also when a later append ends it. The worker starts on first use, holds the process open only while a scan runs, and is shared by every index; if it cannot start, or does not report ready within 5 s of starting (a startup timeout only; a running scan has no deadline), readings are opened on the main thread instead, with the same code. If it stops, the state it held is lost: its readings, including one being scanned, start over from byte 0 on the main thread, and later ones open there too. `scripts/build.ts` compiles the worker into the binary as a second entrypoint, where it sits at its path below `src/`. A debug session (`--debug` or `UATU_DEBUG`) starts the worker at boot and `transcript-scan-check.ts` scans a three-line transcript it writes to a temporary directory below the cache root (removed afterwards), and sets the `claude.transcript_scan_worker_check` gauge in `/debug/metrics`: 1 when that scan ran in the worker and returned the expected rows and end offset, 0 when it did not (the worker did not answer, could not read the shared descriptor or return the rows, or stopped). It is a boot result, not a count of scans. The binary smoke test (`scripts/smoke-binary.ts`) runs its main checks in the normal configuration, then starts a separate debug hub whose session must report 1. `TranscriptIndexes` retains indexes up to 128 MiB of held memory (the log's share in memory, an incomplete last line, the inputs of the tool calls the normalizer remembers, up to 2,048 calls and, past 32 MiB, only of calls still waiting for their result, and 100 bytes a row for the tables of both threads) or 256 indexes, dropping the least recently used first but never the one just read, the parent a subagent transcript was read for, or the transcript in front: the transcript of the latest front history read, a conversation's own or an opened subagent's (the parent a subagent was read for stays retained beside it while the subagent is in front, and is otherwise retained only during reads made for it). Only a front history read moves that exemption: `listMessages` with `intent: "front"` (`TranscriptReadIntent`, `src/chat/provider.ts`). The default is `background`, so a read that does not say whom it is for cannot move it. Every other read the provider makes through the index is `background` too: a subagent's `getSession` lookup, reversible-history state, undo and redo, and paused or resumed crons. The adapter tags `intent: "front"` only for reads made for the conversation a person is viewing: the history route (`GET .../history`), the replay stream's resync reread, and the history reconciliation inside a user's undo, revert, restore or edit-and-resend (its private helpers take the intent as a required argument). Everything else is background: title repair while listing conversations, worker-chain reconstruction and evidence, a subagent's cost attribution, steer-delivery checks, the first-prompt title probe before a dispatch (queued delivery can run it for a conversation nobody views), and the delayed revert reconciliation retries. A background read uses and updates its index, which is trimmed like any other, but it never moves the exemption or evicts the exempt index. An index that is forgotten or fails its read loses the exemption. Nothing in the provider reads a transcript as one string: a resumed session's rebuilt crons come from its index, and restart recovery of an interrupted revert commit asks only whether the fork holds a turn past the boundary, answered by `scanTranscript` (`transcript-one-pass.ts`), one pass in 8 MiB chunks that stops at the answer. A transcript that cannot be read for any reason but a missing file is logged by code only, at session start, resuming crons, revert recovery and the paused-cron listing; the listing logs again only when the code changes or after a read succeeds.

**Claude session lookup.** The adapter checks confinement on every streamed event through `getSession`. For a top-level Claude conversation that reads only its own transcript, and its fork's when the conversation was redirected (`readTranscriptSession` in `src/chat/claude/transcript.ts`), never the project directory; pending, hidden-fork and confinement answers match `listSessions`, which shares the same per-file summary. The summary's head facts (first entry's time, recorded `cwd`, first typed prompt) come from a bounded head scan cached per file: an unchanged file is not read, and a file that only grew (same device and inode) past the 256 KiB chunk holding those facts, or past where the scan stopped at its parsed or single-record limit without them, keeps them and takes its mtime as recency, as a fresh scan would. A whole-file scan that has not found them yet (an image-only first prompt, only CLI-authored records so far) caches its position and partial facts, and a file that grows continues from its last complete line, reading the same window-aligned chunks and checking the same stopping rules a fresh scan would, so its answer is identical. The `ai-title`/`custom-title` scan is cached per file with the offset it reached; a file that only grew is scanned from its last complete line, so a streaming session pays for its appended bytes, not its size. Growth is trusted only after rereading the bytes the entry was built from at the start of the file (its first 4 KiB, or the whole file if it was shorter then; one positional read per cache, counted in `claude-scan-bytes`) and, for the head facts, the recorded `cwd` field itself where it lies past them (a long first record): a file that no longer holds them was rewritten in place and is scanned from the start, as is a shrunk, replaced or same-size rewritten file. Each cache holds 4,096 files and drops the least recently used beyond that, so a project with more transcripts keeps the active ones' positions. A rewrite that keeps the inode, grows the file and keeps those bytes is the one case the caches cannot see; Claude Code only appends past its head.

**Loaded-range refresh.** `readLoadedConversationRange` (`chat/loaded-range.ts`) reads the reader's loaded range once, takes its head read's stream position as the range's, and remembers each row's read position. It then replays the events the page's conversation streams delivered (`ChatEventLog` in `chat/projection.ts`, replayed by `catchUpLoadedRange`) up to the live position, skipping events a row's own read already holds, so the view never goes back to an older state. A read without a change fence (every agent but OpenCode 2.x) answers at the cursor taken before its provider read, so its rows may already hold events published while it read; its snapshot then names where it finished (`readThrough`). A text delta between a row's read position and that point cannot be placed without risking appending it twice, so catch-up refuses it and the refresh reads once more. With the stream lost and the server's replay ring still retaining the head's cursor (`headSequence >= replayFloor`), and no read finished past its own position, it installs at the head's position and the subscription's server replay does the same, the projection carrying the per-row positions until it passes them; the cursor it settles at, the head's or one caught up past it, must still reach `replayFloor`: if older-page reads, or a legacy provider publishing during the head read itself, evicted it from the server's replay ring, it retries once on the warmed adapter rather than subscribing from an expired cursor. If neither can bring the range current it installs nothing and the backoff retry runs. Recovery (`recoverSelectedConversation`) coalesces a request that arrives while it runs; after a coalesced `resync` its current read installs nothing and it reads again after its backoff. Another refresh that installs ends recovery only if it started after the latest resync. The log cannot replay a resync, and a visual's resync shares its terminal event's sequence, so event coverage alone would install the head's pending visual metadata. During undo, redo, revert or restore the composer takes resyncs instead of recovery (`Composer.historyResync` in `chat/composer.ts`), and reads once after the rewrite. That refresh answers any resync before it and, once it installs, the rewrite's own resync (ahead of the newest received position) during it. The stream owner places each resync against the newest position the page received for that conversation and generation, the applied view or a received event an open sequence gap holds back, not the applied view alone. Any other resync, such as a finished visual's (at or behind that position, or without a position to compare) during the refresh, goes to recovery when the operation ends, as if it had arrived then, unless the conversation is no longer selected or a reconnect error after a failed refresh already asks for a retry. Recovery starts no read while a history operation is busy, so it never aborts that operation's refresh; the operation's end wakes only a recovery waiting for it, never one in its backoff.

Chat scrolling is tested at three seams: the coordinated scroll owner's
public interface (controlled frames and geometry), the rendered chat UI
(submission and view-state wiring), and browser E2E (real layout and motion).
Shared transcript geometry supplies a coarse item anchor plus an optional
opaque markdown-content key and offset, so growth inside one long message does
not move unchanged text being read. A fine key can identify a UTF-16 character
within a block; current text nodes and Range geometry are resolved afresh so a
paragraph can rewrap without losing the first visible text line. Browsers without
usable caret/Range geometry fall back to the block anchor. Legacy item-only anchors
remain valid; missing or ambiguous content keys fall back to the item rather than guessing
at a repeated paragraph. An appended paragraph can retain its character anchor
when exactly one current region matches the complete old-prefix fingerprint;
rewrites and ambiguous matches still fall back without persisting raw text.
Nested shell viewports keep their independent owners.
Genuine reader movement captures a fresh reading point; correction echoes retain
the previous point so repeated width changes cannot silently select another line.
When a reader is paused and no answer hold or navigation restore is active,
activating a disclosure summary selects its row before layout changes, even
if a passive correction is already queued. A renderer-generated toggle
cannot take that priority.
Native keyboard and accessibility focus navigation remains authoritative; a
focused button alone does not establish a temporary handoff. A focus transition
can place several ancestor scrollports; each retires smooth catch-up only for
its own actual reveal, with range clamps excluded; a following landing within
the bottom padding of a shrunk bottom is a clamp unless it reveals the focused
control the bottom would clip. So is a landing exactly that padding short of an
unchanged bottom the reader was at, while following or while a staged
restoration awaits its render (WebKit moves there without any input). The
observation expires at
the next correction frame or newer reader input.
Request-pill jumps retain their logical target until queued rendering finishes,
then center the current card through the owner without a second native scroll.
Disclosures focus their summary so Tab can reach the request's controls.
Passive same-view snapshots retain that logical
jump for revalidation against the refreshed transcript, not its old DOM target
or animation. Removal, departure and newer reader choices
cancel that one-shot navigation instead of focusing a stale card.
Render-owned loss of request focus may transfer to the replacement card; a
subsequent focus choice invalidates that proof rather than being overwritten.
Reading geometry excludes descendants hidden by closed disclosure groups, even
when content-visibility supplies nonzero placeholder boxes. A closed row's own
summary remains eligible; offscreen retained rows are not discarded merely
because the browser skips their rendering work.
Loaded ordinary assistant messages use normal layout, so already available text
keeps real geometry as it enters the viewport. Activity rows/groups retain
content-visibility skipping, and closed tool bodies remain deferred. There is no
scripted nearby-row warmup or size cache. This trades some initial layout work
for stable long-history text; browser regressions measure body readiness and
same-word offsets, not physical-device pixel paint.
For a freshly installed parent or child view without a saved reading anchor,
the UI renders the transcript before letting its existing scroll owner perform
initial instant placement on the following animation frame. This avoids the
observed startup rollback after same-frame placement; it is one cancellable
placement, not a retry. Hiding cancels queued work without discarding the
same view's unconsumed instant placement. Reopening or replacing its snapshot
uses current geometry. Departure and newer reader input clear that intent.
The owner stages navigation restoration until an actual transcript render.
Its existing input classification makes newer reader choices, including Latest,
supersede that restoration; layout-only callbacks cannot manufacture a choice.
Departure captures reading state under the displayed projection's conversation
ID, falling back to the outgoing selection only while no projection is installed.
Creation retains that selection locally before publishing the incoming ID for
inventory reconciliation, so a pending outgoing snapshot also keeps its own state.
Durable capture prefers pending placement over incidental live geometry and
preserves the original reading intent beneath a temporary answer hold. UI keeps
per-view identity and storage, not a second pending-placement state machine.
After answer blur, passive same-view snapshots preserve the live reading position
and retain the separate durable anchor for later departure; cancelling snapshot
work is not itself a request to return to that earlier anchor.
Empty loading renders retain placement through hide/reopen, resize and departure
before a read completes. Header Back and browser Back share the finishing capture
path. Legacy stored anchors retain their shape; a finite-offset variant preserves
unanchored pauses without confusing them with following.
Saved reading-anchor restoration and ordinary updates keep their same-frame
render/correction transaction; focused answer holds retain their existing owner.
When browser hit testing is usable, geometry resolves the first viewport row,
the retained row and any explicitly activated row directly instead of measuring
all loaded history. Unavailable or unusable hit testing retains the full-scan
fallback; Markdown and character anchors use the same geometry in either path.
Following measures only scroll extents, not transcript items or markdown blocks.
Native history scrolling classifies movement from extents before taking at most
one semantic measurement for that event. Continuous upward touch movement captures
pause intent once per owned gesture phase; actual native scroll events still
refresh the reading point. New layout work, corrections, direction changes and
renewed gestures invalidate that reuse, so it cannot suppress a new interruption.
Following uses bounded, interruptible movement rather than repeatedly restarting
native smooth scrolling. Reduced motion disables animation; initial presentation
and saved-position restoration are direct. Each conversation/task view retains
its own reading anchor and follow intent within the client session.
Native bottom settling remains browser-owned: follow frames do not clamp an
elastic excursion or round an idle subpixel arrival to the exact bottom.
Rebound alone does not pause following; deliberate upward input still does.
Initial placement, control reveals and requested instant placement remain direct.

Run the focused unit/UI and browser checks with:

```sh
bun test src/chat/anchor.test.ts src/chat/coordinated-scroll.test.ts \
  src/chat/ui.test.ts src/chat/shell-output.test.ts src/chat/shell-output-window.test.ts
bun run test:e2e:perf -- tests/e2e/chat-scroll-contract.e2e.ts \
  tests/e2e/chat-history-scroll.e2e.ts tests/e2e/chat-follow-stability.e2e.ts \
  tests/e2e/chat-sync-scroll.e2e.ts tests/e2e/chat-text-preparation.e2e.ts
```

The contract suite measures actual intermediate positions,
monotonic following, live catch-up after the last layout update against a loose
guard, and reading-anchor drift within 2px. The 300ms catch-up limit is enforced
on controlled frame clocks in `coordinated-scroll.test.ts` and
`shell-output.test.ts`, because live rAF samples include renderer scheduling
jitter. The existing stability
suites additionally guard the single automatic position writer per frame and
layout-work budgets. Tests tagged `@perf` run in the existing isolated CI perf
project; frame traces and failure diagnostics are attached to the test report.
Control-handoff tests make preparatory navigation explicit before recording the
reading-position baseline, so revealing an offscreen control is not mistaken for
movement caused by the handoff itself.
Synthetic fixtures make regression checks repeatable without paid model calls;
read-only real-session inspection is supplementary, not a deterministic CI
guarantee or proof about every device's frame rate.
History-work cases bound row measurements in real browser layout; synthetic touch
and elastic-position tests do not reproduce physical iPhone Safari inertia.
