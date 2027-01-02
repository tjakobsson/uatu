# Chat

Chat is a workspace-scoped web client for coding agents you have already
installed and authenticated yourself. It bundles no agent, configures no
model provider, and holds no provider credentials. Three agents are offered
today — **OpenCode**, **Claude Code** and **Antigravity**, in that order —
and every conversation belongs to exactly one of them, chosen when the
conversation is created and fixed for its life. One agent being missing or
broken never blocks the others.

## Personal Hub chat preferences

The workspace switcher's footer links to **Settings**, which holds
**Personal chat preferences**.
The **Keep workers running when I steer** switch is ON until you change it. It
belongs to your account on that Hub, across devices and workspaces: not to other
users, machine agent logins, workspace defaults or standalone chat. A saved OFF
survives a Hub restart. It has an effect with OpenCode 2, the one agent that
both steers and can move running work to the background. Antigravity offers
**Steer** too, but the switch changes nothing there; Claude Code and OpenCode 1
offer **Queue** only.

Switching it saves at once: the page shows **Saving…**, then **Saved** when the
Hub has stored it. If another device changed the setting first, the switch shows
that device's value and says that yours was not saved. If the save cannot be
confirmed, the switch shows the value the Hub holds and asks you to try again;
no background refresh replays a save. Settings reads the current value on
entry, focus and reconnect. When the stored settings cannot be read, the page
says so instead of showing OFF. The API is authenticated, no-store and
versioned, with server-selected identity and compare-revision writes.

With verified private Hub-to-child trust, ON considers one background request
after an accepted composer steer, Queue → Steer, held Send now, paused-batch
Send now, or submitted Undo/revert replacement. It never runs on job starts,
ordinary idle/queued sends, preference selection or replacement staging alone.
The request affects all native eligible blocking work, including shells.
Admission/resume and backgrounding are separate, non-atomic operations: native
resume may cancel blockers first, and neither acceptance nor backgrounding
promises immediate steer delivery or worker completion. Other users can see
the shared-work effects without having their personal preference changed.

Missing child trust or unreadable preferences makes automation explicitly
unavailable, not ON or OFF; an otherwise accepted steer stays accepted.
Refused, unavailable and unknown follow-ups are reported separately and never
restore an accepted input as a failed draft. An uncertain primary admission is
retained as unconfirmed text/attachments and reconciled read-only, not resent.
Once an unknown admission has settled, an eligible pending entry offers
**Discard local record**. Confirmation explains that this removes only Uatu's
copy: it does not cancel or resend the original, which may still arrive. The
original unknown receipt and native evidence remain intact. Other messages stay
queued until explicit Send now, a newly accepted message submission, or a later
normal idle transition; discard itself
does not send anything. This also covers a Queue entry whose attempted Send now
or switch to Steer became unknown. Resume and withdrawal uncertainty do not gain
this action. A timed-out request whose underlying transport never settles remains
protected and has no discard action; retiring that still-pending ownership is
outside the current scope.
Late evidence never schedules a delayed background request. Same-account,
same-request retries retain the first policy/outcome only while the bounded
in-memory receipt survives (15 minutes after settlement by default, or less
under count/byte pressure). Expiry, eviction and adapter/process restart end
that protection; reload/reconnect never automatically replays the mutation.
After refreshing evidence, an explicit background API request is a fresh action,
not a resend; chat no longer offers a manual Continue control.

Unknown steer/resume retention does not depend on automation being available.
When private child trust is unavailable, the Hub still keeps accounts' operation
identifiers separate without sending unsigned account identity or automation
permission. The first degraded feedback snapshot is also memory-bounded (up to
15 minutes from the proxy decision, or less under capacity pressure); losing
either that snapshot or the child receipt ends composite replay protection.
Queue → Steer and Send now response loss or server errors show persistent
unconfirmed guidance for the current page and refresh state read-only, leaving
an unrelated composing draft untouched. Reconnect/reload does not replay them.
Warnings name the originating action and a short plain-text message excerpt
(a short operation identifier for attachment-only inputs). “Checking conversation
status” lasts only for the read; its completion says either “Status checked;
acceptance still unconfirmed” or that the status check was unavailable. A status
read alone is not an acceptance receipt. Unrelated successes do not clear these
warnings. Notice excerpts are page-local and bounded to 20 operations in each of
100 conversations; neither receipts nor excerpts are persisted.
Multiple warnings share the existing focusable, bounded scrolling feedback
region rather than displacing the message field or primary actions.

## Prerequisites

### OpenCode

1. Install a compatible `opencode` executable by following the
   [OpenCode installation guide](https://opencode.ai/docs/).
2. Run `opencode` as the same operating-system user that runs `uatu`.
3. In OpenCode, use `/connect` to authenticate a provider and `/models` to
   choose a model. Confirm a normal OpenCode prompt works before using Chat.
4. Ensure `opencode --version` succeeds in the environment that starts the
   uatu hub or direct server. A service manager may have a different
   `PATH`, `HOME`, or provider environment from an interactive shell.

**Cost on a subscription (OpenCode 2.x).** Signed in with a ChatGPT plan,
OpenCode reports a cost of zero for the models the plan covers. Chat then
computes what each such step would cost at pay-per-token list prices and shows
that figure as an estimate, `≈ $0.0036`, labeled a list-price estimate for
assistive technology and on hover: on the composer's usage chip, in the
conversation receipt and its totals, on subagent task rows and on background
worker rows. Any total that includes an estimate reads as one too. It is not
money spent: the plan covers the usage. The wire marks such a figure with
`costEstimated` (workspace API revision 40).

- **Prices.** They come from the model catalog OpenCode itself reads,
  `https://models.opencode.ai/experimental/v2.0/api.json`. The workspace server
  fetches it the first time a zero needs pricing, never waits for it, and
  refreshes it at most hourly, revalidating with its ETag. A slow download may
  take as long as it needs; one that delivers nothing for 30 seconds fails. A
  failed fetch is retried after a minute, then at doubling intervals up to the
  hour, without waiting for new usage while there is no usable copy. If
  refreshes keep failing, it stops using a copy that no fetch has validated for
  a day. Tests use a fake catalog and make no request.
- **Arithmetic.** OpenCode's own, as of the 2.6.7 client Uatu pins: per step,
  with the step's context (input plus cache read and write) choosing a
  long-context tier, reasoning priced as output, and the first listed
  cache-write rate.
- **What stays unpriced.** Only OpenAI's own models (provider `openai`) are
  priced: on their protocols the tokens a step records are the tokens OpenCode
  bills. Another provider's zero stays unpriced, including usage a Google AI
  plan covers, which OpenCode also zeroes: its recorded tokens can differ from
  the billed ones. Another provider's price for the same model id is never
  used. Modes and speeds such as
  `gpt-6.1-sol-fast` stay unpriced: OpenCode 2.3 and 2.4 derive their prices
  differently. A model the catalog does not list keeps OpenCode's zero, which
  reads as **no price reported**, and so does all such usage while the catalog
  cannot be had.
- **When the catalog arrives.** Usage is priced where it is read, live or
  from history, from the catalog that read holds. When a catalog becomes
  usable (the first load, a retry after a failure, or a revalidation that
  revives an expired copy), Chat reads every open conversation again, once
  per arrival, as it does after a reconnect. That read carries every usage
  figure and subagent launch in the conversation's history, not only its
  newest page, and rereads those subagents' accounting, so the whole receipt,
  its task rows and worker rows are priced without a reload. A conversation
  that is not open is priced when it is next opened. If one of those reads fails, Chat
  retries it after a second, then at doubling intervals up to a minute, while
  the conversation stays open. If the conversation was read but one of its
  subagents was not, Chat retries at the same intervals at most eight times,
  about three minutes. A subagent still unread then, such as a deleted one,
  is read again whenever Chat next reads the conversation. Retries pause while
  the event stream is down and continue once it is back. Any other read that
  prices the whole conversation ends them.
- **Never replaced.** A nonzero cost OpenCode reports always stands.
- **Settings.** Chat follows OpenCode's catalog settings in the server's
  environment: `OPENCODE_MODELS_URL` names another source,
  `OPENCODE_MODELS_PATH` reads a local file instead of the network, and
  `OPENCODE_DISABLE_MODELS_FETCH=1` turns the fetch off, so these costs stay
  unpriced. Chat reads only the v2 catalog format: a file or mirror that serves
  only the older v1 format, which OpenCode itself converts, leaves these costs
  unpriced. OpenCode 1.x usage is not priced this way.

### Claude Code

1. Install the `claude` CLI by following the
   [Claude Code installation guide](https://code.claude.com/docs/).
2. Run `claude` once as the same operating-system user that runs `uatu`
   and sign in, so the install is authenticated.
3. Ensure `claude --version` succeeds in the environment that starts the
   uatu hub or direct server.

### Antigravity

1. Install Google Antigravity's command-line tool, `agy`, by following
   [Antigravity's documentation](https://antigravity.google/docs/ide/extensions/acp/).
2. Run `agy` once as the same operating-system user that runs `uatu` and
   sign in. Chat uses the login `agy` holds; the Hub's Agent accounts has
   no Antigravity entry.
3. Ensure `agy --version` succeeds in the environment that starts the uatu
   hub or direct server.

**Google's terms for consumer plans.** Antigravity's
[FAQ](https://antigravity.google/docs/faq.md) says that using `agy` inside
third-party coding agents or applications is not supported under consumer
plans, and recommends Gemini Enterprise or Google AI Studio API keys for
third-party agents. Section 6 of the
[Antigravity Additional Terms](https://antigravity.google/terms/) treats
third-party access using Antigravity's OAuth login as a breach. Its
[ACP page](https://antigravity.google/docs/ide/extensions/acp/) says any ACP
client can launch the Antigravity CLI. UatuCode only launches your installed
`agy`, which signs in by itself, and never handles Antigravity credentials.
Whether to use it with a personal plan is your decision.

Each agent owns its configuration, authentication, and durable session
history. uatu never asks for, copies, transmits, or stores provider API
keys. UatuCode Desktop's Keychain contains only hub login credentials and
hub session identifiers, not agent or model-provider secrets.

## Lifecycle And Workspace

The agents run differently. Opening Chat reports availability and
lists every agent's existing conversations merged into one chooser — for
OpenCode that enumeration needs its service, which is started then; for
Claude Code it is a read of native session storage that starts nothing;
for Antigravity it is one short-lived `agy acp` process that lists its
sessions and exits.
Beyond what enumeration itself needs, no agent runs until a conversation
actually needs it.

**OpenCode** runs as one password-protected server bound to an ephemeral
`127.0.0.1` port inside the uatu workspace process, started when an
OpenCode conversation is first needed. The private endpoint and password
are never sent to a browser or exposed by the hub.

**Claude Code** has no long-lived service. Availability is a bounded
`claude --version` probe; each conversation with an active turn, live
background work, or a pending scheduled wakeup runs as its own Claude
Agent SDK session against your installed `claude`, and an idle
conversation holds no process. Conversations resume from Claude Code's
own session storage (`~/.claude/projects/...`), which uatu reads but
never writes.

uatu reads a Claude Code transcript once and then only what was appended
since, so reopening or paging a long conversation does not reread it, and
a conversation opens while the agent is still writing to it. The workspace
keeps those readings in memory, bounded at 128 MiB of transcript and 256
transcripts, dropping the least recently read first. The conversation you
opened or refreshed last is never dropped, even when it alone is larger than
that bound.

**Load older** continues where the loaded history stops, also while the
agent is working. It asks you to reload only when the earlier history
itself changed, such as after a revert or a replaced transcript. When a
conversation is refreshed while it streams, uatu reads the loaded history
once and replays what streamed meanwhile, so the transcript never jumps
back to an older state.

**Antigravity** has no long-lived service either. Availability is a bounded
`agy --version` probe. Each conversation with a turn running, a permission
waiting or its history being read runs its own `agy acp` process, speaking
the Agent Client Protocol (ACP) through the official SDK, and gives it back
after five idle minutes. Opening a conversation reads its history from
`agy`'s session replay, then adds what replay leaves out — file-read output,
denied permissions, and each turn's tokens, model and cost — from `agy`'s
own transcript (`~/.gemini/antigravity-cli/brain/<id>/...`), which uatu
reads but never writes. A missing or unrecognized transcript leaves the
replayed history as it is. When `agy`'s login has expired, a conversation
already listed is read from that transcript alone; without one, opening it
shows the sign-in notice until you sign in through `agy`. uatu keeps no copy
of Antigravity conversations of its own. Workspace shutdown ends
every `agy` process uatu started, together with anything it left running.

### Sending, steering and queued messages

Opening or restoring a conversation first loads its snapshot. Until it loads,
Send and Rename stay disabled; any saved draft remains intact. The message
field is disabled during initial loading. If the read fails, you can edit the draft,
including while **Retry read** is pending, or choose another conversation.
A send shortcut during draft-only recovery reports that nothing was sent and
keeps the draft. Loading never submits input automatically. Once loaded, you can
keep drafting while an earlier submission or cancellation is in flight.

The send button says what it will do: **Send**, **Queue** or **Steer** while a
response runs, **Ask** for a side question. The line of keys below the composer says the same.
In touch mode it shows once you type on a hardware keyboard.
**Steer** taps steer ordinary text while OpenCode V2 is busy; the separate
**Stop**, shown while a response runs, cancels that response, which keeps a "Stopped" marker. Hold Send continuously for **2.5 seconds**
to queue automatically, exactly once without releasing: a silent **500ms arming
delay** precedes the **2-second countdown**. Release before 500ms steers once.
Releasing during the countdown (500ms–2499ms), dragging outside the original button, Escape, lost capture,
pointer cancellation, leaving the tab, moving the target or changing the
draft/conversation/configuration cancels without sending.
No extension or progress appears during arming, so an ordinary tap never flashes
the indicator. At 500ms the full pointer-transparent envelope appears 104px above
the fixed Send target, limited by visible viewport space. Its outer bounds stay
fixed while only the green fill moves bottom-to-top and the countdown runs from
2.0s to zero. Reduced motion retains the same information and fixed bounds.
The visual is viewport-owned, outside composer/dock clipping.
Its fixed origin is sampled from a stable, inert zero-size probe in Send's
client-coordinate space before the frame's paint writes, avoiding repeated
write/read layout flushes and a second keyboard-pan translation in embedded
browsers. A layout change that
moves Send still cancels the gesture; moving the feedback does not move its target.
The Send target never moves. Idle held
sends dispatch normally, rather than inventing a pending queue entry.
There is no Send dropdown. Keyboard users can hold Space on Send for the same
2.5-second Queue action; Enter activates Send immediately. Escape cancels the
hold and preserves focus. Send's accessible description says what the button does
with the current draft (send, steer, queue or ask) and explains these keys.

A message you send while reading further up brings you to it, and following resumes.
A message held in the dock leaves your place alone, as do replies and tool output
that arrive while you read.

A compact “Tap to steer · hold to queue” hint appears only with an eligible
ordinary-text draft while work is running. An accepted held queue submission
retires it for this browser/base path, not the account. Cancellation, refusal,
an uncertain outcome and an ordinary tap do not retire it. If browser storage
is unavailable, successful use is remembered only for the current page.
Desktop Enter in the message field steers; on touch devices Enter always adds
a newline and Ctrl/Command+Enter steers. Alt/Option+Enter queues where the
delivery choice is available. These shortcuts are fixed: legacy saved delivery
choices are ignored, not deleted, and there is no delivery-default setting.
Send's accessible description names the shortcuts. Idle messages send immediately. Claude Code
and OpenCode V1 queue busy follow-ups without offering steering; the Queue button's
tooltip says so. Pending images
and native commands queue rather than being labelled as a text steer; replacement
submission retains the native staged-revert semantics.

Some agents take a steer into the running turn as soon as it is sent and
cannot withdraw it afterwards. They declare **immediate steering** instead of
steering. The composer works the same way: a Send tap, desktop Enter or touch
Ctrl/Command+Enter steers ordinary text while the agent works, and
Alt/Option+Enter or the 2.5-second Send hold queues. The steer goes to the agent
at once and appears once in the timeline, as an ordinary message where the
agent took it, so the pending messages panel never shows a Steer entry, a
switch back to the queue, or a withdrawal action. A steer the agent refuses
returns to the composer with its reason; one whose delivery cannot be confirmed
is kept as unconfirmed and never resent. Queued messages wait until the turn
that carries the steer ends. **Send now** follows the rule for agents without
steering: it is offered only while the queue is paused or the conversation is
idle.

While native steering is available, the configuration pill identifies **Next
turn** choices. Changed model, mode and reasoning settings apply to queued or
new turns; steers retain the active turn's settings. Differing staged choices
show this distinction before submission and describe it to assistive technology.
The pill does not invent the active turn's configuration from later queue
admissions, and the extra explanation is absent for idle or unchanged settings.
A choice not yet sent is kept with the draft over a reload, on that device. It is
dropped when the conversation's configuration has changed since, or when the agent
no longer offers the model.

Touch keeps Attach and a two-line **model · mode · effort** pill inline. The header
names the agent, and **Auto** stands for a model the agent chooses.
Only declared/selected values appear; in a narrow pill the effort drops out and a
long model name truncates, with the full identity available to assistive technology and the familiar model chooser on activation.
The second line shows actual context occupancy and known used/limit. It says
nothing until the agent reports occupancy, and never substitutes cumulative
worker/session usage.

### Side questions with /btw

OpenCode V2 offers `/btw <question>` as a native one-shot answer from existing
session context, independently of foreground work. It admits no user message,
does not interrupt/resume/background the parent, and executes no agent tool loop.
Answers stay page-local, outside provider history: **Side answer ready** opens
the response from a small transcript-edge notice, without a composer block or
completion-time focus/scroll change. The reader uses the same sanitized Markdown
as normal chat, with selectable text and locally scrolling tables/code. It opens
at the answer's beginning with Close in its header; Escape closes only the reader,
retaining an expanded worker list, and returns focus to the notice. Empty native text is
reported honestly (the model may have attempted a tool call). Pending attachments,
images and quotes alike, are refused and retained; V1/Claude do not offer this command, and typing it there
is refused rather than sent as an ordinary prompt. No automatic replay/retry is
performed. Like native inference it may consume model usage; these tests use only
the scripted fake, not a paid/live model. User-installed native plugins retain
their existing hooks; this is not a new sandbox against arbitrary plugin code.
If inference fails while you compose a newer draft, that draft stays unchanged;
**Side question failed** retains the original question and failure for inspection.

Workspace file references in side answers use the same watched-file resolution
and pointer/Enter/Space actions as normal chat, including qualified paths and
line numbers. Opening one closes the reader and brings the file into the existing
Preview surface without reloading the app; the draft, conversation and page-local
answer remain available. Hub workspace URL prefixes are preserved. Safe external
links retain normal new-tab behavior; malformed, traversing or unrecognized
references are not promoted into workspace file actions.

### Code and file names in replies

**Wrap** and **Copy** stand above every finished code block. Long lines wrap
until you turn Wrap off. That choice applies to every code block in Chat, and this
device remembers it. Copy always writes the original lines. Without Wrap, code
fades to a line at the edge where it goes on.

A file name in a reply opens that file in Preview. In touch mode, and in a
desktop window too narrow for both, Preview takes Chat's place, and Back returns
to the conversation.

### Choosing a model

Type in the configuration panel's search and press Enter to take the first
match. **Let ‹agent› choose**, which the composer shows as **Auto**, is available until the conversation has run with a
model. From then on a prompt that names no model keeps the one in use, so
start a new conversation to leave the choice to the agent.

A reasoning level stays when you switch to another model that offers it. When
the new model does not, the panel says so beside **Reasoning**, and the level
returns with the next model that offers it.

### Pending messages

The pending dock counts steers and queued messages. Each entry has its delivery
badge, a separate **Paused** chip when applicable, and message-specific actions.
For duplicate text and image-only entries, accessible action names also identify
a stable pending-message number while that entry remains in the dock. Each
successful action updates the dock silently; errors and uncertain outcomes remain visible.
An ordinary action refusal is not delivery evidence: the dock rereads the queue
and keeps messages the server still holds. If that check fails or omits the
queue, the current entry stays visible with an error. Nothing is automatically
resent; an unconfirmed withdrawal still permits only an explicit withdrawal retry.
Paused messages wait for your next message or an explicit send action. Your next
message joins the end of the list and delivery starts again at the top, so the
paused messages go to the agent before the one you just sent. The line above the
list says so once, **Paused** and the order, and the send button reads
**Queue** while your message would join the list. **Send only this** on a paused
card sends that message and leaves the others held; it reads **Send now** when
nothing else is held. OpenCode 1.x has neither.
**Send N paused steers now** wakes them together. Sending a queued message as a
steer also wakes paused steers; its label and confirmation explain that effect.
Other dormant queued messages remain held. Undo's count-only warning explains
which batch will accompany the replacement, without repeating message text.

Desktop and touch use the same compact worker card: one subtle border contains
its disclosure header and rows. Active workers show agent, model with latest-used
reasoning effort, cumulative tokens and cumulative child-session cost (USD).
Wide desktop rows align on one line with separate 28px Stop targets; touch keeps
44px targets and normally two lines. Very narrow phones use a third metadata
line rather than hiding the agent/model. Finished workers use dense rows.
A value that is **not reported** leaves its place empty, and the tooltip there says
so; shell tasks have no reasoning/session cost. A reported zero is a dash, labeled
**no price reported**, once a step has ended (before that, OpenCode's zero total says
nothing about the model, so the cost reads as not reported). Sub-cent costs retain
four decimal places, and smaller nonzero costs show `<$0.0001`.
Effort comes only from the child's own execution metadata: OpenCode 2.x reports
`model.variant` on step-start/history assistant records. It is the agent's
execution report, not an independent downstream provider echo. Current OpenCode
1.x and Claude message history do not report applied effort; their configured
selection, the parent's selection, and model-name guesses are never substituted.
Cost comes only from an authoritative cumulative session aggregate: OpenCode 2.x
`SessionInfo.cost` on the existing history metadata read and live
`session.usage.updated.cost` snapshots. They replace rather than add to each other.
The native total includes compaction usage and retains spend hidden by revert;
visible assistant-message sums cannot establish that total and are never a fallback.
Steps OpenCode reported as costing 0 and Chat priced at list prices (see
[Cost on a subscription](#opencode)) are not in that total, so their figures are
added to it. A visible step's figure follows the current read in both the
worker row and the receipt, so they agree: a new catalog rate reprices it, and
once the catalog has expired both show the dash. Only a step a revert hides
keeps its figure, as OpenCode's own total keeps reverted spend. OpenCode's
reported cost never falls; an estimate can. List-priced compaction usage, and list-priced steps outside the
child-history read, are not added.
Current Claude and OpenCode 1.x integrations do not provide this authoritative
aggregate, so their worker session cost is not reported even when task/message
prices are available. Missing aggregate data remains unknown, not a partial sum.
OpenCode reports zero for a model it has no price for, so the worker row treats
an unpriced zero as unpriced, as the conversation receipt does, rather than
asserting a free `$0.00`. Reused-child occurrences repeat one session snapshot
without adding it to task/parent receipts or including descendant costs. Recovery
uses existing child-history accounting; inspection reuses its own bounded read.
Parent refreshes normally revalidate cached child history at most every 30 seconds,
not on every paint. Covered reads also revalidate cached nested associations and
retry changed source evidence before publication, even within that interval.
Ordered live removals protect model/effort/token accounting
from older refresh and inspection reads; a later live upsert may recreate the
message. Removal fences are bounded: retiring one invalidates older reads first,
and parent-cache eviction clears its fences. Native lifetime cost remains separate
and is not reduced by message removal. Legacy subagent/background summaries
are not repeated above this card. Inspection, history and saved dismissal remain
available.

The historical accounting-authority check used the `@opencode/client` 2.0.28 contract and
[OpenCode v2.0.28 projector](https://github.com/anomalyco/opencode/blob/026b106bc5d41b679ffc413264229c340871e4d3/packages/core/src/session/projector.ts#L58-L72):
usage updates only the named session; step completion and compaction's
[`UsageRecorded`](https://github.com/anomalyco/opencode/blob/026b106bc5d41b679ffc413264229c340871e4d3/packages/core/src/session/compaction.ts#L616-L622)
add to that session, revert does not subtract spend, and `UsageUpdated` publishes
the resulting aggregate. It is the agent's USD accounting, not a billing invoice.
Pending is a separate compact disclosure **below** the worker card, before the
composer—not a heading between the worker header and rows. Both cards use the
same header, chevron and surface styling. Each open content pane scrolls on its
own, without moving either header, the other pane or the transcript; there is
no shared outer scroller. Long lists divide the measured budget, while short
or collapsed lists yield unused space. Reverted history, TODOs and scheduled
wakeups also remeasure when opened; their bounded panes include the header,
borders, content gap and outer margins so actions remain scroll-reachable.
With both cards collapsed, normal transcript/safe-area budgets remain wherever
the measured minimum headers, whole actions and composer leave that space. With
either expanded, cards can use most of the region left after measured header,
composer, notices and safe-area padding. Touch mode
keeps 20% of that region for conversation, bounded to 32–96px; whole actions can
reduce it, down to the lesser of 16px or 10% of the remaining region in an
insufficient band. Short lists do not fill
that capacity: they return unused height to conversation. This expanded policy
also applies while the composer stays focused with the software keyboard hidden;
the collapsed hardware-editing percentage cap cannot override it. Adding a second
or fifth pending entry grows the card naturally until the measured budget is full.
Collapsing both cards
restores the normal budget without changing the reading intention. For example, a 230px
landscape keyboard band has a 44px app header, 46px composer and 72px for two
closed cards plus spacing: only 68px remains, not the normal 92px (40%). Both
cards stay visible; touch does not switch to Show work or hide their headers.
If the screen cannot physically fit whole actions, the transcript
yields first; the pane you focus or touch then receives priority while both
headers and the composer remain available. Desktop's explicit constrained
Show work sheet may cover the chat header, never the composer; work never
moves to a touch top sheet. Routine model
timing notes stay inside expanded Pending, while replacement/batch consequences
remain available in its content pane when collapsed. Batch actions live below
the count header so they cannot change its disclosure styling or scroll away
the worker header.

The [PR-hosted screenshot gallery](https://github.com/tjakobsson/uatu/pull/519) covers the
composer, workers, pending entries, hold countdown, inspection, questions, side
reader, personal automation preference and uncertain/replacement feedback using
synthetic fixtures only. The [capture guide](screenshots/opencode-chat/README.md)
records the capture source and limitations.
Selecting a card header also grants its body action space; allocation happens
after the native click so moving the header cannot swallow a touch. In enlarged
short landscape, physical 44px chrome/action minima replace rem-scaled empty
space, and inter-card spacing can yield to retain both headers and a whole
selected action. Pending restores its content offset after disclosure changes,
scoped to the conversation for the current session; other conversations start
with their own offset. Neither restoration nor pane selection moves the sibling
scroll position or the transcript.
Short keyboard/landscape layouts use compact input controls and counts;
uncertain feedback has its own scrollable band (a bounded column in landscape),
so it cannot consume the draft field. The inline model/context pill opens the
real configuration picker directly, without a second Options panel or context
circle. Paused-batch Send and replacement warnings remain available while typing.
Outside picker taps dismiss it without activating controls below it.
The touch picker reflows when Chat's visible area changes, including after a
short viewport expands again. Short layouts reduce spacing around the model
list while retaining complete model rows and touch targets. Browser regressions
cover resizing, scrolling to the last model and selecting it; physical-iPhone
acceptance remains user-owned.

**Edit** opens a pending message in the composer and leaves it at its place among
the queued messages, marked **Being edited**. Send reads **Save**: the changed message goes back
to the same place. **Cancel edit** leaves it as it was. Until then it is not sent,
and later messages wait for it, also when the reply ends. A steer that OpenCode
still holds is withdrawn first and waits below the remaining steers; after Save or
Cancel it is a steer again while the turn runs, behind those already there, and
stays queued otherwise. The edit survives a reload. Another screen
shows that the message is being edited, and Edit there takes it over; the first
screen then keeps your text as a draft.

If you are already writing something else when you press Edit, Chat sets that draft
aside, text and images, says so above the composer and brings it back after Save or
Cancel. If delivery wins first, **Too late — already delivered** is informational: your
private draft stays intact and the delivered message appears only once.

If withdrawal cannot be confirmed, the pending entry and private draft stay
visible. Chat checks status read-only; an empty inbox or filtered/reverted
history does not silently remove the uncertain input. **Retry withdrawal**
explicitly retries cancellation of the same native inbox ID, never resubmits
the message. Edit and Steer → Queue remain unavailable until confirmation;
duplicate clicks cannot start concurrent actions on the entry. Cancellation
confirmation removes it; delivery confirmation says **Too late — already
delivered** and the message stays delivered once. An inconclusive retry leaves
the entry visible. Resume uncertainty remains read-only; settled unknown
admissions can offer the separate token-guarded local discard described above.
The retry
classification is page-local: after reload, a generic unconfirmed entry alone
does not establish that withdrawal retry is safe.

Read-only worker recovery separates failed reads from successful but inconclusive
checks. Failures retain backoff. After three unchanged successful checks in an
external recovery cycle, Chat waits for new source evidence, explicit refresh or
reconnect instead of polling indefinitely. Verified new execution progress can
continue discovery. Missing history or an exhausted check budget never means that
work completed or input was not delivered. Ongoing updates are coalesced without
discarding safe independent recovery results.

An exhausted cycle retains bounded scheduling state. Unrelated source activity
can restart it no sooner than 30 seconds after exhaustion; quiet sessions do not
poll automatically. Genuine new worker evidence, explicit refresh and reconnect
can restart recovery immediately. Held entries blocked by an unconfirmed held
admission are shown as paused, rather than promising ordinary delivery.

### Background workers (OpenCode V2)

OpenCode V2 exposes native background-worker inspection and controls. Automated
acceptance uses source-shaped OpenCode 2.0.29 records with client 2.0.28.
Isolated real-provider acceptance also passed native launch/completion, mixed
worker/shell conversion, stop scopes and disconnect recovery on those versions.

A background subagent's successful launch is not its finished result. Chat
tracks its running, completed, failed, or stopped outcome separately, links the
launcher to one result, and keeps its child transcript inspectable after it
settles. Children need not appear in the conversation picker. Worker results
are not editable steers and do not produce a successful-parent-turn push alert.
The settled inspection strip links back to that result instead of repeating
the report. Pending worker permissions/questions remain visible in workspace
attention even before you open their parent conversation.

Chat has no manual **Continue while workers run** or **What continues?** control.
The existing background API remains unchanged: it requests all eligible blocking
jobs, including shells, without stopping them; acceptance can be a no-op.
Only the verified personal Hub steer policy automatically backgrounds work.
Standalone has neither that account policy nor a manual chat background control;
native agent facilities and the existing API remain available.

A native question is not backgroundable work: OpenCode 2.0.29 awaits its form
answer before that tool completes. Detached children can keep working while the
parent waits, and child questions remain mirrored into the parent for answering.
Uatu neither answers nor cancels questions automatically. `/btw` asks a separate
one-shot question about existing context while work continues; it does not bypass
an unanswered foreground tool question or execute a new agent task.

Account usage stays beneath the inline actions when reported. The model
pill opens the single picker directly. The worker summary remains reachable
with hardware or software keyboards and in short landscape. Its compact header
uses a small chevron; expansion stays in the bottom dock through keyboard resize
and viewport pan, without flipping above the conversation or forcing keyboard
blur. Pending counts, paused-batch Send and replacement warnings
remain available while typing.
Touch has one initially collapsed pending summary and one worker summary.
Pending counts distinguish steers from queued input without repeating the total
or zero categories (for example, **1 queued** or **2 steers · 1 queued**).
Its header matches Workers' 28px minimum; compact cards share the delivery label and message
line where they fit, followed by inline actions. Pending actions are at least 36 points high, also on an iPhone Duo, with independent
12px gaps, including before Remove;
existing confirmation safeguards remain unchanged. Composer Send/Stop and
paused-batch Send stay 44px.
Pending message leading scales with text enlargement (14px type/20px leading at
default size, 28px/40px at 200%); multiline cards grow naturally inside Pending's
independent pane instead of overlapping lines or imposing a fixed card height.
Queued image rows and thumbnails stay within the card width when text is enlarged.
Pending footers and action groups can shrink to the card width; long labels such
as **Send now + paused steers** wrap without truncation. Paused-batch actions
scroll inside Pending's content pane, never in its count header. Counts stay
visible; confirmation wording and paused-batch delivery semantics stay intact.
As before, enlarged replacement warnings may take extra space from the transcript
to keep their full text and controls reachable. When the warning plus primary
chrome cannot fit, the touch surface scrolls vertically; Pending keeps its own
content pane and a whole warning, and the composer remains scroll-reachable.
The warning's reading allocation includes the actual bottom fade height, so
the scroll signal does not paint over its last line.
The native conversation picker ellipsizes long selected titles within its own
control; its option list retains the full titles and normal keyboard navigation.
Conversations that wait for you come first in the list, under "Needs your answer".
Other conversations say "Needs your answer" or "Working" after their title when that
is so, and "N waiting" beside the picker opens the most recent one that waits.
A shrinkable, paint-contained wrapper isolates native selected-value painting
from the surrounding layout instead of relying on native control overflow rules.
On touch, Rename and New conversation stay beside the picker on the same row,
with 44px targets even at enlarged text. New conversation uses a plus SVG with
the same accessible name; desktop keeps its text label. Long selected titles
yield width instead of pushing actions onto another row. In a narrow or short
panel the waiting count and context usage move up to the workspace's line, so the
title keeps its row. Header actions stay
outside the paint boundary; no header-level overflow clipping is added.
Touch transcript-edge navigation is contained within the transcript, so a
Latest button taller than an enlarged short-landscape reading strip cannot
paint or receive taps over the header or adjacent work controls.
The wrapper draws the focus outline outside its paint boundary. The labeled
native select, complete option names, and browser-owned popup remain unchanged.
The 40% phone/short-landscape
reading budget applies to collapsed cards whenever whole actions and headers
physically fit; expanded cards use the small conversation strip above. A smaller
band prioritizes the pane being used without overlapping the composer.
Worker counts distinguish
**Working**, **Unresolved**, and **Finished** (including confirmed failed/stopped)
occurrences. A request positively linked to the current execution reads
**Needs your answer** and counts under Working. It reveals the existing main-session
permission/question card, with the same request ID, notification and answer flow;
it does not create a second request. A request that cannot be attributed to a
particular task remains available in the main session without being assigned to
an old task merely because they share a child session.

**Checking status…** counts under Unresolved and lasts at most ten seconds per
recovery cycle; repaints, unrelated updates and retries do not extend it.
**Session active · task unverified** means the child session is
active but its current execution cannot be assigned to that task. Unobservable
work reads **Status unavailable · last seen …**, using the last positive task
observation, or explicitly unknown time when none exists. A positively identified
execution end without a correlated outcome reads **Ended · result unavailable**;
it remains Unresolved, not successful, failed or cancelled. Unobservable,
ambiguous and ended work has no running animation or growing execution timer.
Recovery is automatic; there is no worker **Check again** control.

Counts and rows use the same deduplicated executions: actual background shell
tasks count, ordinary foreground commands do not. Zero-count categories are
omitted. Dismissed counts are not shown; when no visible workers remain the whole
worker card disappears. Expansion shows one flat
list: active work first, then finished work ordered newest first from available
execution timestamps, without a second disclosure. Native V2 terminal reports
retain their provider clock and show **Reported** rather than an exact finish
time: live events time inbox admission, stored messages time delivery, so recovery
can change this clock and the finished order. A missing report clock falls back
to reported execution duration, then launch (**Started**), never local receipt
time or a launcher's completion. These clocks add no worker-state or accounting
authority. A result awaiting launcher correlation has no known start; without a
provider report clock it shows no time. Rows open inspection or retained results;
launch references and their costs remain in the transcript/timeline. Names use
14px type and compact model/effort, Σ cumulative-token and session-USD columns
(11px at default scale), with distinct working, unknown, finished, failed and
stopped glyphs. Wide desktop rows align agent, title and metadata on one line,
with separate 28px Stop/Inspect targets. Visible wide timing captions retain the
full clock and provenance label; long agent/kind prefixes may ellipsize, with the
complete metadata also available in its tooltip. Settled timing metadata stays
hidden on narrow layouts. Narrow desktop/touch rows put the title
first and metadata below; very narrow phones wrap one additional line. Missing
agent/model/usage/effort/cost is not invented. Touch **Stop** remains a separate
44px target with an 8px gap; unknown execution state disables it. Settled rows
retain the approved compact inspection density and narrow-width fallback.
**Dismiss finished**
stays on the right of the same compact header, not in a footer. Unavailable and
ended-without-result rows also offer an individual **Dismiss**. In a Hub these
are personal account state, synchronized across that account's devices and
scoped to the stable workspace, conversation and exact execution. Proven launch
aliases preserve identity across history/replay; a reused child session alone
does not. New executions never inherit an old dismissal. Dismissal changes only
summary visibility, never provider history, work, requests or a task's outcome.
Finished rows without an activity envelope retain immutable native task,
launcher or result anchors. OpenCode V2 rows match only provider-proven qualified
identities and aliases. A complete launch identity names its execution. A
notification-only row instead has a separate provisional identity naming that
native notification, stable across replay and restart without depending on
clocks, status or display text. Dismissing it does not establish a launch
association or grant activity/Stop trust. The current native data supplies no
proven notification-to-launch link: if an exact launch later replaces that row,
it may reappear rather than inherit the provisional dismissal through a guessed
child/time match. Contradictory notification source or worker evidence also
does not inherit the old mark.
Older unqualified call/task marks stay stored unchanged but no longer hide
qualified V2 rows: some previously dismissed rows can reappear and may be
dismissed again with their current qualified identity. Reusing a launcher
identifier with contradictory native facts does not carry a dismissal to a new
execution. If native identity is incomplete, the row stays visible with
dismissal guidance; bare call/task/result keys are not substitutes. **Dismiss
finished** still processes supported rows and reports skipped entries.
Verified activity and positively linked pending requests automatically resurface.
Workspace Working also uses verified background activity rather than a retained
running job status. Unresolved work does not create a Finished badge when
verification is lost. A content-free internal activity fact keeps an observed
work epoch pending through uncertainty; genuine settlement can finish it later
without a new Working interval. Existing attention behavior is unchanged:
Awaiting cancels prior finish eligibility, and clearing a request alone does not
create a finish. First-seen uncertainty or quiet does not invent prior work.
Conditional dismissal intent is recorded before waiting for the workspace
lifecycle lock; authoritative reads and durable saves still run inside that
lock. Activity arriving during the wait therefore invalidates an older action,
including an execution's first dismissal. Pending reads and mutations share an
8,192-request admission limit. Abandoning a request releases its action authority
immediately, but its capacity slot remains occupied until the queued wait drains.
Save/read failures are reported rather than silently claimed as synchronized
success. Saves sync the private temporary file before an atomic rename, but do
not sync the parent directory. A power loss immediately after saving can roll
back presentation state; this is not a power-loss durability guarantee.
An unsuccessful explicit dismissal keeps its own action feedback after
an unrelated successful personal-state read; a new applicable explicit action
can supersede it. Recovered identity/storage-health guidance remains separately
owned and can clear automatically without preserving a stale warning copy.
Chat remains available if retirement of an old mark cannot be saved;
an old dismissal can then reapply to an unavailable row after restart, but never
hide currently verified activity or pending requests. Non-Hub source/test
presentation remains device-local; its old marks are not migrated into Hub state.
There is no Restore finished control. Results and their inspection remain in
the timeline; summaries count only visible rows.
Σ usage is cumulative, not context occupancy.
Touch's deliberate worker expansion is kept per conversation within this page's
bounded presentation cache; new work and settlement do not open touch details.
Replacement/batch warnings, applicable batch Send and actionable operation
feedback stay outside the collapse. Successful sends, queue actions and
automatic-background outcomes produce no confirmation notices; failed,
unavailable and unknown guidance remains tied to its source operation; unrelated
Remove, delivery changes or later successful steers cannot clear it. A Settings
read failure means that page cannot confirm the saved preference, not that the
server has disabled a saved ON policy in another tab or device. In desktop UI
mode, Workers opens when visible Working or Unresolved work first appears; Pending
opens when entries first appear, including paused entries. A deliberate collapse
holds throughout that nonempty active-work or pending batch, including further
arrivals. Once that batch is empty, the next batch opens again. Settlement alone
never closes an open card, and finished-only history does not open Workers.
Touch starts collapsed and opens only deliberately. Choices are page-local,
bounded to 200 conversations and isolated by conversation and selected UI mode;
switching modes is not a gesture, and temporary selection clearing during refresh
does not end a batch. Tablet desktop mode follows desktop disclosure policy even
when its touch-first controls retain comfortable density.
Desktop cards share only a measured capacity, never an outer scroller. When both
are collapsed the cap is 40% of the measured chat panel (and 25rem), with the
lesser of 12rem or 35% reserved for conversation. Expanded cards in desktop mode
prefer a 50% reading reserve, whatever the pointer, bounded to 200–420px;
physical action minimums can reduce it. Expanded desktop work first reserves a whole transcript
action plus its scroll insets. If both work panes cannot keep their full
allocations, the inactive pane compacts before the dock falls back to Show work;
both headers remain reachable when an inline action still fits.
Touch mode uses the smaller
reserve described above. Expanded cards do not require Show work when normal
in-flow actions fit. A new replacement warning is revealed once within Pending after the restored
draft has laid out; later updates respect deliberate independent pane scrolling.
Non-empty desktop work reserves at least 52px (3.25rem when larger) so a full
44px action and visible focus ring can be exposed. The transcript yields to
its reserved floor first. If the measured remaining space cannot fit that
minimum, **Show work** opens a scrollable sheet above the composer rather than
clipping actions; **Close work** or Escape restores the entry. Drafts and
persistent feedback stay intact. Keyboard focus reveals the complete action
and ring within the work scrollers, without panning the outer surface.
A desktop chat panel lower than 36rem folds Workers and Pending to their one-line
headers by itself and gives a one-line draft a single composer row, so the
conversation keeps the room. A card you open there stays open, and the Show work
sheet shows every card as usual. A docked terminal leaves the panel 180px and
15rem (420px at the usual text size) wherever the window has them.

**Stop parent** affects the current parent execution and its still-blocking
dependencies, not detached workers. **Stop worker** targets that verified
worker only. An accepted request stays **Stopping…** until the provider reports
its outcome. A later provider-owned completion notification can wake the
parent again; Stop is not a permanent ban on future turns.
Confirmed working workers, including foreground agents, label the action **Stop parent**.
On touch devices, it opens an in-app explanation and confirmation before cancelling;
unknown workers and settled history alone neither relabel Stop nor trigger that
confirmation. Cancel leaves all work untouched.

Undo/Revert hides reverted transcript history, not independently verified live
detached workers. Those workers remain inspectable and offer Stop when their
exact current target is verified. Completed reverted history stays hidden;
neither recovery nor a worker's later completion restores the reverted turn.

Stopping a shell removes its provider record and output. If removal prevents
final capture, OpenCode can report **failed**, even after the process exited.
An exited process whose native job is still unsettled remains **Ended · result
unavailable**, with no running animation or growing execution timer. Its removal
action remains available only with retained exact-occurrence authorization and
fresh ownership/job validation. Task details and confirmation explain that it
can delete the job/output and prevent final capture. Process exit alone never
authorizes removal; settled jobs and unverified targets do not offer the action.
An already confirmed completed report stays completed. Output already received
can remain in the open view, but missing provider output cannot be recovered
after reload; there is no persistent output archive.
An in-app confirmation explains this destructive effect. Cancel or Escape
closes only that confirmation, restores focus and makes no stop request.
If the shell settles while confirmation is open, focus returns to the surviving
inspection action rather than the parent composer.

Reconnect reads history, pending results and current execution evidence.
Complete history is reused only within a connected event generation, invalidated
by session events, and reread after disconnection; execution/inbox evidence stays fresh.
An unchanged recovered snapshot does not need another resync solely because it
contains a large settled result. Genuine progress after that snapshot can still
exceed the bounded replay window and require authoritative recovery.
A covered read also preserves a recovered message's original request identity
when a newer native update omits its client nonce, without assigning that identity
to unrelated messages or enlarging correlation retention.
Unavailable child-session lookups do not make the parent's own transcript
unreadable. Child details and controls still require verified ownership; a
partial worker check is not evidence that omitted workers finished or disappeared.
Later successful reads can restore those details without restarting the agent.
The whole V2 history read has a bounded 25-second window, separate from the
shorter worker checks. Reverted settled results stay hidden even when child
details are unavailable; missing details alone do not hide a visible worker.
Undo's replacement snapshot follows the same rule: temporary child enrichment
failure alone does not discard an earlier visible settled worker, its known
accounting, or inspection identity. Explicitly hidden native origins still remove
reverted work, and retained presentation never renews Stop authority.
The same protection applies to an exact visible foreground subagent tool's
known inspection, model, and accounting when optional child fields disappear.
Changed occurrences and current ownership contradictions still revoke them.
If that tool is older than the newest history page, its exact accounting carrier
still appears in the first snapshot without changing the message page or cursor.
Concurrent foreground updates keep their exact association in attribution order
without overwriting newer fields or charging their spend again to a sibling call.
If a changed occurrence or input leaves the shared child's call set unproven,
history and live updates withhold aggregate redistribution. Exact known values
remain available; mismatched amounts stay unknown until authoritative recovery.
A later accounting restatement or ownership lookup alone cannot restore that
allocation; the current call set must be proven coherent first.
This also applies to a single foreground launcher after cached completeness
expires: successful child ownership does not attach an old invocation's cost or
model to changed input or occurrence clocks. Without current accounting, only
the exact retained call set may reuse task receipts. Last-known session totals
remain separate; a completed accounting read can restore current task values,
including an authoritative zero.
That binding must belong to the retained accounting, not merely the latest
native presentation: a live tool update before history begins cannot carry an
earlier invocation's receipt onto changed input or occurrence clocks.
Evicting an accounting transcript does not permit subscription merging to restore
pricing that current history withdrew from a changed invocation.
After a successful source-current child undo, an exact retained launcher can
show the child's reduced task cost without clearing cohort restrictions.
This also works in ancestor-only views without opening intermediate
conversations. Exact immutable path and current native visibility evidence must
remain valid through queued publication; changed, missing, or expired proof
cannot reprice the receipt. A branch hidden by that undo is withdrawn only from
complete current own topology, not missing optional enrichment.
When several ancestors are open, one accepted update from the same bounded
rewrite must not block its remaining ancestor updates; independent native
changes still keep their own precedence and invalidation checks.
Promptly verified own accounting is also independent of descendant completion:
if a grandchild read expires or its ownership lookup is unavailable, available
own cost/model remain usable while descendant completeness stays unset. Own
prompt/accounting proof does not establish complete outgoing topology: it cannot
clear positive cohort deficits, authorize deeper bindings, or withdraw hidden
branches. Without current outgoing topology, a deeper receipt needs an exact
immutable retained relation matching both current launcher occurrences; changed
parent occurrences or copied line objects cannot acquire that binding from IDs
or positional pairing. Readable current native tool inputs, clocks, prompt origins
and visibility also invalidate stale cached launchers even when unavailable child
ownership strips their normalized association; this evidence grants no ownership.
If a verified live launcher arrives after the accounting snapshot was captured,
the older reconstruction retries within its existing bounded read rather than
dropping the newer edge or claiming complete descendant accounting.
Source, ownership, cancellation, and generation changes
still fence those amounts; session lifetime totals remain separate from task receipts.
Known limitation: after a changed deeper launcher recovers to a positive receipt,
a later root-only refresh can retain that amount despite current native zero
accounting. This separate second-rewrite bug is tracked in
[#608](https://github.com/tjakobsson/uatu/issues/608), not fixed by this recovery change.
If another client commits the revert before Uatu sees its staged boundary,
discarded settled worker results must still disappear rather than return from
retained state. Separate native-origin evidence preserves visible workers under
unavailable enrichment without confusing them with committed-away work;
positively recovered inbox and independently live work keep their own safeguards.
An enqueued result is not yet a stored result. Successful pending-inbox reads
preserve its current fallback text even if optional active-worker inventory
expires; this text grants no inspection or Stop authority. Observed delivery and
stored-result provenance still govern removal of committed-away results.
An earlier visible launcher does not preserve a later reverted report. Fresh
ownership evidence that contradicts the parent or workspace revokes retained
child inspection and accounting associations; temporary lookup failure alone
does not establish such a contradiction.
This also removes a hidden result's earlier fallback notice if ownership later
recovers and the result's presentation identity changes, so the next subscription
snapshot cannot restore that reverted notice.
For a visible result, a retained or recovered verified worker also supersedes
the same native result's fallback notice in history and subscription snapshots;
existing subscribers receive the notice removal. Without a matching verified
worker, the fallback remains readable. Unrelated notices and results are retained.
Disconnected delivery can change the stored timestamp without creating a new
native result. Supersession follows the recorded exact fallback relation, while
changed content, mismatched result/child identities, and newer updates stay protected.
A retained worker's old summary cannot suppress newly changed report text merely
because result and child IDs match. Current parent-owned text remains readable.
Child cost/model reconstruction also has a bounded optional-read window.
Unavailable accounting keeps its known values without inventing zero or
completeness, and a later read can retry rather than blocking parent history.
Saturated ownership lookups must not let optional accounting repeatedly restart
its own parent recovery; genuine ownership counterproof still invalidates stale reads.
Shared transcript reads keep each caller's cancellation window separate: an
optional enrichment deadline cannot cancel a required reader still waiting on
the same transport. The transport is cancelled when no reader remains.
Missing visible descendant links also leave accounting incomplete, even when
the child's own cost is known. A later parent refresh retries those links rather
than caching the partial tree as complete; unavailable enrichment confined to a
reverted hidden suffix does not invalidate the visible accounting tree.
Missing evidence means **Status unavailable**, not finished or cancelled.
Activity and Stop authorization are independent: an owned task with positively
verified current activity can show **Working** while Stop is unavailable. Task
details explain the unavailable control in ordinary text, including on mobile;
a Working label is never permission to interrupt an unverified native target.
Ownership here means that the native job or child session belongs to this
conversation. A fresh native read identifying the current shell launch as
running can establish Working without a complete Stop record. Merely retaining
a partial live reference is not conflicting execution evidence and must not
cancel that read; actual reuse, command/owner contradictions and observation
gaps remain conservative. Session/output inspection does not require Stop
authorization.
This is not a promise of execution survival
across service restarts. Reused child sessions can have ambiguous results, and
native interruption/removal APIs have no atomic occurrence precondition against
an external continuation or replacement after validation.

Fresh shell validation compares retained live native birth identity, including
its native start and hashed output/context fields, not just parent and command.
Positive contradictions revoke the old target even before a replacement birth
frame arrives. Missing birth or current identity withholds Stop rather than
creating a baseline from history or the current lookup; inconclusive reads do
not invent permanent contradictions. This private control proof does not become
a universal requirement for independently verified Working status.

Positive agent child-identity or parent-ownership contradictions also revoke
retained occurrence controls and aliases, including concurrent Stop validations.
A delayed older owned response cannot restore them; an incomplete or missing
ownership response only withholds that action rather than inventing revocation.
Occurrence-aware reverted visibility, stream verification and output reads use
the same contradiction rules; they cannot leave an older Stop proof usable
after observing a replacement.
Positive foreign-workspace ownership remains private contradiction evidence,
not a missing-record result for validation purposes; ordinary readers still
receive no foreign record. Recovery rechecks activity/reference provenance after
visibility awaits so an older Working snapshot cannot survive a later known
contradiction. Missing private control proof alone does not withdraw Working.
Control fields are independently rechecked before recovery returns: revocation
during visibility validation disables the old Stop offer even for ended,
unsettled jobs. A parent-only relationship mismatch withdraws only the affected
child associations, preserving independently owned nested workers; true identity
or workspace contradictions retain their subtree safeguards.
Stream and recovery share exact-occurrence activity derivation, so compatible
native ends, starts and canonical request changes observed during visibility
validation are not overwritten by an earlier snapshot. Recovery reuses retained
positive activity rather than reviving Working from old start evidence alone;
end clocks come only from native proof.
Known associations include retained prelaunch births and verified parentage,
not only admitted rows. A positive contradiction before launcher success fences
delayed admission and replay; unrelated ordinary reads create no such state.
Session detail, inventory and creation records share this observation before
workspace filtering. Positive parent contradictions also fence directly verified
children whose birth/task rows have not yet arrived, without recursive traversal
into independently owned nested conversations.

Partial live updates may carry a provider-proven `launchRef` before their complete
execution identity is available. This reference lets the same launch recover
personal dismissal tracking automatically after qualified identity and durable
retirement are confirmed. It is not a dismissal key or alias, and grants no Stop
permission. Unmatched references, real identity ambiguity and storage failures
keep their visibility fences and guidance; row/child IDs, clocks or stream
generation alone never clear them. Reference continuity is guaranteed only
within the retained native stream generation; restart or a gap does not prove
that a new observation belongs to an earlier partial launch. The optional field requires workspace API
revision 33; the Hub revision remains 12.

Stop also depends on bounded safety records identifying the particular worker
run. Cleaning up display records does not disable targets whose verification
evidence remains retained. If that evidence is missing, revoked or cannot fit,
the target's control stays unverified with Stop unavailable—even if a status read
succeeds. Separately established task activity can still show Working.
History alone does not recreate lost control proof. Unretained targets can remain
unavailable for the provider runtime's lifetime; reconnect does not erase known
revocations. These internal limits do not prevent workers running or messages
being sent. Chat does not automatically restart, cancel work or delete data to
clear them.

Reconnect does not permanently disable controls for every future worker. A new
occurrence needs positively observed native birth and matching invocation proof,
plus fresh ownership and state checks. A content snapshot arriving after reconnect
is not sufficient. If a native hook rewrites a shell command so its birth cannot
be matched to the launcher, that target stays uncertain with Stop unavailable.
User-command shell transcript notes are kept separate from
background-worker report retention; ordinary shell use does not spend that
worker-control budget.

A first child may be born while its launcher is executing, and its first native
execution may start after that launcher returns. These orderings alone do not
revoke the task: association requires positive parent/workspace, compatible
accepted invocation and first-execution evidence. Competing invocations,
intervening execution boundaries and contradictory identity remain vetoes; a
fresh active-session lookup does not clear old revocations. Native event-envelope
clocks are distinct from stored session timestamps and tool-part clocks. Tests
exercise these timing shapes through the public provider seam, not a claim that
an exclusive cause was captured for every historical screenshot.

If a response is lost, Chat reports **Outcome unknown** and refreshes without
replaying the mutation. Same-request retries are deduplicated only while the
in-memory receipt exists: by default up to 15 minutes after settlement, possibly
less under capacity pressure, and never across adapter/process restart.

**Optional workflow tip:** Prefer background subagents for independent work
when useful, non-overlapping work can continue. Keep dependent work foreground;
avoid overlapping writes or use isolated worktrees. Rely on completion
notifications rather than polling. This is advice, not an always-background
policy: Chat does not install instructions or change agent/model defaults.

### Scheduled wakeups (Claude Code)

Claude Code can schedule a future turn for itself with `ScheduleWakeup`,
`CronCreate`, or `/loop`. uatu learns about these wakeups from the SDK's
`Stop` hook, whose `session_crons` field lists what the session holds when
a turn ends. While at least one wakeup is pending and nothing else runs,
uatu keeps the session alive and the conversation is in the scheduled
state. The composer names it, as in "1 wakeup scheduled · next about
20:03", and lists each wakeup with its prompt, whether it repeats, and
roughly when it next fires. The time is uatu's reading of the cron
expression. Claude Code fires on its own clock. You can still prompt in
this state. Each wakeup also gets a timeline row that moves from
scheduled to fired, cancelled, or lost. A fired row links to the turn it
started.

When a wakeup fires, Claude Code starts a turn by itself. The turn opens
with a Wakeup header that carries the wakeup's prompt, so it never looks
like a message you typed. uatu spots the turn through the
`UserPromptSubmit` hook. It uses the hook's `source` field when the CLI
sends one. The CLIs tested so far don't, so uatu falls back to matching
the prompt against a pending wakeup while none of your prompts is
outstanding. A reopened conversation replays fired wakeup turns with the
same header when the transcript records their origin. Claude Code 2.1.281
and later write that down. For older transcripts, uatu matches the prompt
against the scheduling call earlier in the same file.

Each wakeup in the list has a **Cancel**. **Release session** cancels every
wakeup, then ends the session, and the conversation goes idle. uatu refuses
a release while a turn runs, or while background work would die with the
process.

Ending the process is not enough to stop a cron. When a session resumes,
Claude Code rebuilds its `CronCreate` crons from the transcript, and a
recurring one fires again within a minute, without a prompt. So uatu
enforces a cancel itself. It remembers the cancelled wakeups for the
conversation, and when one of them fires in a later session, it blocks
the prompt through the `UserPromptSubmit` hook. The blocked fire makes no
model call and starts no turn, and uatu never keeps a session alive for a
cancelled wakeup. The agent's own `CronList` still shows the cron, because
Claude Code has no way for a host to delete one.

What happens when a session ends with wakeups pending depends on the
tool that made them:

- A `ScheduleWakeup` lives only as long as its process. Its row reads as
  lost, with a notice that the agent's schedule did not survive its
  session.
- A `CronCreate` cron reads as paused. It fires again once the
  conversation runs, which means once you prompt it. Claude Code drops
  a one-shot cron whose time passes before then.

A conversation opened without a live session lists its paused crons next
to the composer, read from its transcript, each with a Cancel. uatu never
starts a session on its own to keep a schedule running. The paused list
is uatu's reading of the transcript: the first turn after a resume
reports what Claude Code actually rebuilt, and any row it did not restore
reads as lost.

`CronCreate` accepts `durable: true`, but Claude Code downgrades it to
session-only when the session runs through the SDK. Chat never sees a
durable cron.

The canonical first watched root is the immutable working directory for
every agent. For a direct multi-root command, later roots remain available
to Preview but Chat uses only the first root. Browser requests cannot
select another working directory, and conversations belonging to another
canonical directory are not listed or accepted.

Stopping the uatu workspace stops its OpenCode child and any live Claude
Code sessions, ending their active turns and any scheduled wakeups they
held. Completed history remains in
each agent's own storage and is available when the workspace starts
again. Closing a browser, PWA, or UatuCode Desktop window does not stop a
hub workspace.

### Antigravity conversations

An Antigravity conversation streams `agy`'s replies, thoughts and tool
activity into the same timeline as the other agents. A command shows its
output and exit code, an edit adds its file changes, and a tool waiting for
your permission shows as waiting. A permission card offers exactly what
`agy` offers: **Allow once** and **Reject**, with nothing that approves
future requests.

- **Models and thinking levels.** The model picker lists the models `agy`
  advertises, with their thinking levels (`low` to `xhigh`, as `agy`
  names them) as variants, and the modes default, accept edits and plan. `agy` starts a
  reopened conversation on its own default, so the conversation's chosen
  model, level and mode are applied again before its next prompt.
- **Commands.** `agy`'s slash commands are offered with their
  descriptions and sent to `agy` as the prompt text.
- **Images.** Image attachments are offered only when `agy` says it
  accepts image prompts.
- **Steering.** Antigravity takes a message sent during a turn into that
  turn at once (immediate steering, above). `agy` has no acknowledgement
  for a prompt, so the steer is confirmed only by `agy`'s answer to it,
  which usually comes when the turn carrying it ends. Until then it shows
  as "Sent — waiting for the agent to confirm", and nothing waits for it:
  you can queue follow-ups, edit them in the pending messages panel, and
  send another steer. Once confirmed, the steer appears in the timeline
  where you sent it. If `agy` answers the steer with an error, its text
  returns to the composer with `agy`'s reason. If the turn is stopped or
  `agy`'s process ends first, the steer stays unconfirmed and is never
  resent.
- **Context and tokens.** The context indicator follows the used and size
  figures `agy` reports, and each turn carries its token usage.
- **Cost.** `agy` reports tokens but no price, so Chat prices each turn
  from a table built into UatuCode: a snapshot of [models.dev](https://models.dev)'s
  Vertex AI rates (Standard tier, Global endpoint), including the Claude and
  GPT-OSS models `agy` offers, taken on the date recorded in
  `src/chat/antigravity/prices.ts` and regenerated with
  `bun run scripts/update-antigravity-prices.ts`. Chat makes no network
  request for prices. Thinking is inside `agy`'s output count and is priced
  at the output rate, cached reads at the cache-read rate, and cache writes
  are not priced. Base rates only: long-context tiers are not applied,
  because a turn's usage is not broken down per request. Thinking levels
  share their model's rate, a model id naming one level (such as
  `gemini-4-neon-low`) is priced as its model, and the orchestrator models borrow their
  family's price. A model the table cannot price leaves the turn without a
  cost rather than a zero. The figure is shown like other agents' costs,
  with no "estimated" marker; it is only as current as the snapshot, and a
  provider's price change after that date is not reflected until the table
  is regenerated.

Not supported for Antigravity: rename, undo and redo, background workers,
questions, subagents, scheduled wakeups, `/btw` side questions, plan usage,
and typed model ids. Tested against a fake `agy` only, not against `agy`
itself: cancelling while a permission card is open, plan updates, quota
errors and image prompts. A quota error appears as "Antigravity could not
answer" with `agy`'s message.

## Marking The Preview For Chat

You can point the agent at parts of a rendered Markdown, AsciiDoc or HTML
preview instead of describing where they are.

- **Selected text.** Select text in the rendered preview and choose **Add to
  chat** beside it. The selection is cleared once its quote is taken, also
  inside a rendered HTML page.
- **Picked elements.** Turn on the element picker in the preview action bar.
  Hover an element to see its element path, and click or tap it to mark it;
  click or tap a marked element (or anything inside it) to unmark it. Drag
  with the mouse to draw a box; with a finger or a pen, press and hold until a circle
  appears around it, then drag. The box marks the blocks it covers: a
  paragraph, heading, list item, quote, code block, table row, image or, in
  an HTML page, any element with a box of its own counts when the box
  reaches it sideways by any amount and covers at least half of its height.
  A container (a list, a section) is marked as one only when the box covers
  all of its height; otherwise the blocks inside it that the box covers are
  marked. So a box started in the middle of a paragraph and dragged down
  marks that paragraph and each block it covers by half or more, and a
  heading it only brushes stays unmarked.
  Dragging a box to an edge of the preview, or of a scrolling box inside the
  page, scrolls it, faster the closer you get, and the box grows with the
  content. A box can
  start on a link, an image or a button and end outside the HTML frame. If
  the browser takes a held finger anyway (to drag a link), the box follows
  the finger and is marked when you lift it. Marks
  build up a set of at most 10 elements, each outlined. The bar at the bottom
  shows how many are marked (for one, its element path); **Add N to chat**
  adds them all as one quote and ends picking, **Clear** unmarks everything,
  and **Cancel** or Escape ends picking without adding anything. While the
  picker is on, a one-finger drag and the mouse wheel still scroll, and the
  marks stay as you scroll. On a touch screen Uatu does that scrolling
  itself, so the browser cannot mistake a long press for a scroll: a flick
  keeps scrolling after you lift your finger, and a tap stops it without
  marking. Like the browser's own scrolling, a drag moves the innermost
  scrolling part under your finger that can still move that way (a page's
  scrolling main area, a wide table or code block, sideways too), then the
  ones around it; a drag mostly up and down, or mostly sideways, keeps to
  that direction. Pinch zoom is off while picking; turning the picker off
  brings it back. A long press opens no text
  selection, callout menu or link or image drag, and a selection already in
  the preview is cleared. The page's own click handlers do not run while
  you pick.

Each addition attaches one quote to the selected conversation's draft. It
shows as a chip in the composer, beside any staged images, naming the file
on its first line and the place on its second: the lines and element path, or
"2 elements" for a set, and "with note" for a review comment. A long file name
or element path is shortened in the middle, keeping its end (the path's first
and last steps); the chip's tooltip and accessible name keep them whole. The
text you typed stays as you typed it. Click or tap a chip to read the whole
quote; × removes it. When you send, Uatu adds each quote, in the order you
added them, as plain text after your own words, so every agent receives the
same message; a message can be only quotes. The whole message, quotes
included, must fit the 64 KiB message limit: Send refuses a larger one, names
its size and keeps everything for you to remove a quote or shorten the text.
Quotes are kept with the draft in this browser, like its text: they survive a
reload, are cleared when the message is sent, and come back with the text
when a send fails, a pending message is edited, or undo restores a message.
In the timeline your message shows your words with the same chips under them,
also when it is read back from the agent's history. In the message the agent
receives, each quote starts after a `<!-- uatu:quote -->` line (an HTML comment
that rendered Markdown hides), so a quote you paste into your own words or a
review note stays part of that text. A line of yours that is exactly that
comment is sent with a backslash in front and shown as you typed it. A message
typed in the agent's own interface with that line but no quote after it shows
as text.

The quote names the file, the source lines when Uatu knows them, the element
path for a picked element, and the text. In rendered HTML the file is the page
shown in the preview at that moment, which can differ from the selected file
after you follow a link inside the page:

<!-- quote-example: formatQuote output, checked by src/preview/review-model.test.ts -->
```text
In `docs/page.html` lines 42–57 (`main > section.pricing > h2`):
> Choose your plan
```

Several picked elements make one quote that names the file once and lists the
elements in document order, whatever order you marked them in:

<!-- quote-set-example: formatQuoteSet output, checked by src/preview/review-model.test.ts -->
```text
In `docs/page.html`, 2 elements:

Element `main > section.pricing > h2`, lines 42–57:
> Choose your plan

Element `p#lede`, line 58:
> Plans for every team.
```

A line break or backslash in the file name or element path is written as
`\n`, `\r` or `\\`, so each header stays on one line. A quote without known
lines names only the file. Text longer than 1,200
characters keeps its start and end around `…`. A quote of several elements
takes at most 32 KiB (half a chat message's limit), so their texts are
shortened further when they would not fit together. The preview stays in front; a
confirmation says **Added to chat** and offers **Open chat** (desktop) or
**Show Chat** (touch), unless the chat is already in front (the desktop chat
panel open beside the preview). With no conversation selected, the agent menu
for a new conversation opens first with your last-used agent preselected;
dismissing it adds nothing. When the chat has not loaded yet (the first
addition after opening the page), the menu opens at once with **Loading
chat…** and fills in with the agents when they are known; while it loads,
only its **Cancel** or Escape ends it, so a click elsewhere does not drop the
quote.

### Review mode

On a Hub workspace, **Review mode** in the preview action bar collects several
comments before anything goes to chat. While it is on, **Add comment**
(beside a selection, or in the picker) pins a comment with its quote instead of
adding it to the draft. Several marked elements pin one comment (**Add comment
on N**) that lists each element's place and quote, and is sent as one quote of
all of them followed by its note. The review panel, under the toggle on desktop and a sheet
above the tabs in touch mode, lists the shown document's comments with an
editable note each. Comments on other files wait under **Other files (N)**,
collapsed, by file name, each file with **Open** to show it (and from there
send its comments). **Remove** deletes one. While review mode is
on, the picker's button and its bar say **comment** instead of **chat**, and
in touch mode the bar sits above the sheet.

**Send to chat** attaches the shown document's comments to the draft, one
quote chip per comment in document order, each holding its quote followed by
its note, and then clears them; other files' comments stay. Sent, the review
reads as:

<!-- review-example: reviewQuotes output as sent, checked by src/preview/review-model.test.ts -->
```text
<!-- uatu:quote -->
In `docs/guide.md` line 3 (`h2`):
> Install

Rename to "Getting started".

<!-- uatu:quote -->
In `docs/guide.md` lines 12–14 (`p`):
> Run the installer and follow the prompts.

Mention the macOS permission prompt.
```

Comments are kept on the Hub for your account and that workspace, so they
survive reloads and appear on your other devices; other Hub users never see
them. Uatu saves a note when you pause typing or leave the field. If you
hide, reload or close the tab first, it also sends pending edits immediately
with a keepalive request. This last save is best effort: the browser can
refuse it if the review list exceeds its keepalive budget or you’re offline.

Your other open pages update when you add, edit or remove one. When two
devices change the list at once, Uatu applies your change again to the latest
list instead of overwriting the other device's. If both devices edit the same
comment's note, Uatu does not overwrite the other device's note: it shows that
note and keeps your text in the field, and typing in the field again saves
yours. A note you edit while **Send to chat** is still choosing the agent or
creating the conversation keeps its comment, with your newer text saved;
only the version that went into the draft is cleared. A workspace keeps at most 200
comments of at most 4,096 bytes each, quotes included, each referring to at
most 10 places; Uatu shortens the quotes of a new comment so that about 1 KiB
stays free for your note, refuses a comment beyond the limits, and says which
limit was reached. Unsent comments expire 30 days
after their last edit, and open pages drop them when they do. A page left
open after its workspace was removed from the Hub can no longer read or
change the comments of a workspace added later under the same name; reopen
the workspace from the Hub.

A comment on the shown document is marked **Possibly outdated** when the
document no longer contains its quoted text at its lines; it keeps the
original quote. Comments on other files are checked once their file is shown. In a
comment on several elements, each element's quote is checked on its own and
the one that moved is flagged. For HTML,
Uatu compares against the file's source text at those lines, without markup,
because it cannot read the sandboxed page. A comment whose file was deleted
stays listed as **File missing** until you remove or send it. Outside a Hub,
review mode is not offered.

## Agents Viewing Rendered Pages

Claude Code and OpenCode 2.x agents can look at workspace pages the way you
see them. The `uatu-render` tools render an HTML, SVG, Markdown or AsciiDoc
file, take screenshots, read the page as text and click or type in it. They
run without a permission prompt, and each call appears in the timeline as a
tool step named for what it did, such as **Render: open** or **Render:
screenshot**, with screenshots as thumbnails that open in the media viewer.
Hover the step's name to see the agent's own tool name, such as
`mcp__uatu-render__render_open` for Claude Code or `uatu-render_render_open`
for OpenCode 2.x. Only Uatu's own `uatu-render` tools skip the prompt: if you configure an
OpenCode MCP server that is also named `uatu-render`, its tools and Uatu's ask
for permission like any other tool, and Uatu logs a warning naming the server.

<!-- render-tools: checked against the uatu-render group by src/chat/uatu-tools/render-tools.test.ts -->
| Tool | Parameters | What it does |
| --- | --- | --- |
| `render_open` | `path`, `viewport` | Renders a workspace file and reports its title, viewport, page size and your settings for the file. `viewport` is `desktop` (1280×800, the default), `phone` (390×844) or `{width, height}` from 240 to 2560 pixels. |
| `render_screenshot` | `mode`, `ref` | Returns a PNG of the visible viewport (the default), the `full` page, or one `element` by its reference. |
| `render_snapshot` | none | Lists the page's headings, landmarks, text, links, buttons and form fields, each with a reference, the element as `<tag#id.class>` when it has an id or class, and its source lines when known. |
| `render_click` | `ref` | Clicks an element. |
| `render_fill` | `ref`, `text` | Replaces the value of a field, select or editable element. |
| `render_press` | `key` | Presses a key, such as `Enter` or `Shift+Tab`, in the field last filled. |
| `render_scroll` | `dy`, `ref` | Scrolls by `dy` pixels or to an element. |

Each conversation has one render page. `render_open` replaces it, and the
other tools act on it. References from `render_snapshot` stop working when
the page reloads, navigates or is opened again; the agent then takes a new
snapshot. A snapshot line such as `- text "Clicks: 0" <p#clicks> [ref=…]
(lines 12-12)` shows the element's id and first two classes so the agent can
find it in the source. Long ids and classes are shortened, and no other
attribute value appears.

**Your open tab does the work.** Uatu renders the page in a hidden frame of
your open, visible tab of the workspace. It does not change your preview,
scroll position, selection or focus, and it works whichever conversation the
tab shows. Only tabs of the Hub user who sent the conversation's latest
message take the work; other users' tabs never see it. When several of your
tabs are open, the first to answer keeps the page. If no suitable tab
answers within 15 seconds, the tool tells the agent that Uatu must be open on
the workspace. If you close or hide the tab holding the page, the next call
says the render page was lost and the agent opens it again.

**The page follows your settings.** HTML renders in the same sandbox as the
preview, with your **Allow external resources** and **Disable scripts**
choices for that file on the rendering device, and the result names them. No
tool argument can loosen them. Markdown, AsciiDoc and SVG load workspace
resources only. External images are blocked, page scripts do not run, and
Mermaid diagrams are not drawn. SVG shows as an image.

An agent can open HTML you haven’t opened yourself. Page scripts run by
default and can use WebRTC to send workspace data outside Uatu, even when
external resources are blocked. For HTML you don’t trust, use **Disable
scripts** for that file on the rendering device. This WebRTC limitation
does not apply to the Markdown, AsciiDoc or SVG wrappers.

**Clicks stay inside the workspace.** Page handlers run as they would for
you. A link with `href="#"` stays on the page, and a handler that cancels a
click by returning `false` or calling `preventDefault()` keeps the page in
place. A link to another workspace page loads it in the render page; a link to
any other site is not followed, and the result says so. The browser also
blocks scripts from navigating the render frame to another origin. Forms
do not submit and popups do not open.

**See what the agent sees.** While a conversation has a render page, its
composer shows **Agent is viewing** with the file's path, in every tab showing
that conversation. When the preview shows that same file, its header says
**Agent is viewing this file**. In touch mode, the Chat tab shows a small ring
while the conversation has a render page, so you can tell from the Preview
tab. The tab holding the page also offers **Watch**, beside the composer line
and the preview's badge: a floating panel on desktop, or a full-screen sheet
in touch mode, showing the live page scaled to fit. Watch is view-only: your
clicks there do not reach the page. All of these follow the conversation
selected in Chat, show from page load without opening Chat first, and
disappear when the page is lost.

**Screenshots are DOM-based captures.** Uatu redraws the page from its DOM
and styles, so canvas contents, video frames, some CSS filters and fonts the
page cannot read back may differ from what your browser shows. The result
says so. Images are scaled down to at most 1568 pixels on the long edge and
2 MB, never refused, and the result says when it scaled one. A call fails
after 30 seconds, and a workspace runs at most four render calls at a time.

## Images And SVG In Replies

Agents can show PNG, JPEG, and SVG directly in their replies using ordinary
Markdown image syntax:

```markdown
![Screenshot of the result](images/result.png)
![Architecture diagram](images/architecture.svg)
```

Reference-style images and images inside Markdown tables use the same capture
rules. Sanitized raw HTML image tags also use this path; they cannot bypass
capture by supplying a remote URL. Raw HTML SVG code examples remain code—use
a Markdown `svg` fence for a preview.

Paths are relative to the agent's workspace, not the document currently open
in Preview. The image must be in a location permitted by Uatu's existing
file-serving policy; exposure-excluded, denied, and outside-workspace files are
not imported. Built-in exclusions follow VS Code's file-exclusion defaults;
build output and secret-like filenames are not excluded by name alone.
A Git ignore rule alone does not exclude a file from exposure;
use Uatu's `ignore.exclude` policy for that. Symlinked workspace roots work,
but symlinks below a watched root cannot bypass these checks. Additional watched
roots do not expand the agent workspace's capture boundary. A named-file watch
authorizes only that file and uses the static-file policy's single-file ignore
scope. Each directory watch applies its own exclusions; a separately watched
nested directory can authorize an image excluded by its parent watch.
Finish writing a file before embedding it. Image content
returned only inside a tool result is not automatically displayed.

A fenced code block labelled `svg` also becomes an inline preview. **Source**
shows the original SVG, and **Copy source** copies it without changing it,
including a leading UTF-8 BOM and CRLF line endings.
For stored captures, open **Source** first; copying becomes available once the
source has loaded, so the copy click retains browser clipboard permission.
SVG files embedded with Markdown have the same controls. Previews use the
browser's image renderer, not active SVG markup in the chat page. Scripts,
embedded HTML, and external resources are not supported.
SVGs can use a `viewBox` without explicit `width` or `height` attributes.
Side answers, plan previews, and Agent reports without captured snapshots keep
SVG fences as visible, copyable code and images as inert references rather than
showing unavailable preview widgets. Streaming updates preserve keyboard focus on
retained visual controls. Valid XML comments remain inert in previews; malformed
comments cannot repair otherwise invalid SVG markup.

Visuals appear during streaming. An unfinished SVG fence shows
"Generating image…" until its closing-fence line ends or native text completion
confirms it. An apparent closing fence at the current streamed text end can
still become ordinary SVG text in the next update. Images fit the message
width without cropping; tall diagrams scroll with the conversation. An SVG
with only a `viewBox`, which declares no size of its own, fills the message
width; an SVG that declares a width keeps it.

Each image preview zooms inline, within its own box, so the reply around it
never moves, except an image inside a disclosure `<summary>`, which stays a
plain image capped to the message width so activating it toggles the
disclosure without zoom controls or opening the viewer. A visual shown smaller than 96 CSS pixels in width or height has
no inline zoom; selecting it opens the fullscreen viewer. With a mouse, hovering the image or focusing it shows **Zoom
in**, **Zoom out**, **Fit** and **Open fullscreen viewer** controls, and
dragging a zoomed image pans it, as do the arrow keys while it has focus;
panning the image itself, by key or by finger, does not stop the
conversation following a live reply.
On an image narrower than 200 CSS pixels the controls sit just outside it,
so they do not hide it, in the first place that shows all of them inside
the visible area, clear of any sticky header or other fixed bar: above the
image, else below it, else beside it, and only where none of those does
(an image taller than the view, in a column with no room on either side)
over the top of its visible part. Where no place shows them whole, such
as when a sticky header or the edge of the view cuts into every one, they
go where the most of them is visible, measured in pixels, which can be over
the top of the image. The wheel
keeps its browser default over an inline image: it scrolls the conversation,
and a trackpad pinch does what it does elsewhere on the page; neither zooms
the image. On touch, pinch the image to zoom it rather
than the page, and drag one finger to pan it once zoomed; a drag that reaches
the image's top or bottom edge goes on scrolling the conversation. That
scroll is your own, as any other is: scrolling up that way pauses following
a live reply, and scrolling back down near the end resumes it. At fit, one finger
still scrolls the conversation. An image zoomed by touch keeps **Fit** and
**Open fullscreen viewer** shown, also on a touchscreen laptop; one zoomed with
a mouse or trackpad hides its controls once the pointer and keyboard focus
leave it, as at fit. Streamed text arriving in
the same reply keeps an image's zoom, and so does a change in the
conversation's width, such as a rotation, unless the image's shape changes
or it becomes smaller than 96 CSS pixels: then it returns to fit.

Selecting a zoomable image at fit opens the fullscreen viewer, and so does **Open
fullscreen viewer** (an image inside a disclosure `<summary>` toggles the
disclosure instead). While an image is zoomed inline, dragging it pans, and
clicking or tapping it does nothing: it does not open the viewer. Enter or
Space on the focused image still opens the viewer. Attachment thumbnails, in sent messages, the queue and the
composer, open the same viewer directly, showing the full image. They have
no inline zoom at any size, because a thumbnail is only a preview of the
image. The viewer shows the attachment's name, or a visual's alt text, as a
caption across the top, exactly as given. It opens at fit, clear of the caption and the
toolbar, unless together they would take more than half its height (a phone
held landscape), where the image is fitted larger beneath them. It pans by
drag and zooms with the wheel, a trackpad pinch and a touch pinch. A
trackpad pinch reaches the viewer as Ctrl+wheel in Chromium and Firefox, and
as WebKit gesture events in Safari; the viewer zooms with either. Over a
caption or toolbar too long for its space, a plain wheel scrolls that
instead, while a trackpad pinch there still zooms the image. It also supports double-click or double-tap
on the image or the empty area around it to fit, its toolbar, which shows the zoom level relative to fit, the
`+`, `-`, `0` and `f` keys (with Ctrl, Cmd or Alt they stay the
browser's), and the arrow keys to pan (Shift for a larger
step). Raster images also offer **1:1 actual pixels**. It closes on
Escape, its close control, or a single click or tap on the empty area around
the image once no second press follows (a press that starts or ends on the
image does not count, and the tap never reaches the page beneath); a click on
the image, a double-click or a drag leaves it open. Closing it returns
focus to the image or thumbnail that opened it, or to **Open fullscreen
viewer** when that opened it, and leaves any inline zoom as it was. Zoom is never saved, so leaving the conversation or reloading
shows every image at fit. The viewer opens only in-browser object (`blob:`)
images, such as attachments staged in this browser, or images from the
page's own origin (same-origin).
Selecting Source while an SVG is generating keeps that tab and its focused
control across text updates, while the displayed source continues to grow.

The first successful capture of each image occurrence is stored in Uatu's
workspace state. Editing or deleting its original file does not change that
image in chat, including after a reload or workspace restart. To share a new
version, add a new image occurrence. Files deleted before their first
successful capture cannot be recovered. Captures are limited to **10 MiB
per image and eight visuals per message**; user-upload formats are unchanged.
The first eight observed occurrences keep their slots, including unavailable
ones. Removing an occurrence, resolving an earlier reference, or changing
rendered order does not make room for a ninth capture. Text parts belonging to
the same native assistant message share that budget for every agent.
Small metadata and raw-byte sidecars avoid parsing large base64 records on
subsequent history and image reads. Existing canonical records stay untouched;
their first access may still read the legacy record to derive those sidecars.
If sidecars cannot be stored, reads fall back to the canonical record. This
optimization uses additional app-state disk space, not additional captures.

Admission choices from intermediate unreleased test builds are not migrated.
Their stored files, IDs, and bytes remain untouched and resolvable, but an old
test conversation may show a different set of up to eight previews after
upgrading. The permanent limit begins on first processing by the new implementation.

External image URLs are never loaded automatically, even with Markdown image
syntax. Their references remain available as links. Ordinary URLs stay
links rather than becoming previews. Unsupported image URL schemes remain
escaped, non-clickable reference text. Invalid or unavailable visuals show an
explanation and preserve the reference or SVG source. A local file missing
during streaming is retried once when the reply finishes.
Raw HTML keeps its container context until sanitization. Script bodies follow
the sanitizer's strip policy; image-like text inside inert containers or quoted
attributes is not imported as a separate visual.
Reference-style image destinations on an unfinished definition line remain
provisional until the line ends or the reply completes.
Steering does not finish the current reply or consume its completion retry;
reloading or opening another client while it continues preserves pending visuals.
OpenCode 2.x history uses stored execution boundaries to keep current-execution
tool-call messages pending and older executions terminal, including across pages.
API-message completion alone does not end that execution. Classic OpenCode 1.x
cold/restarted history lacks those boundaries: completed tool-call messages are
conservatively finalized and may refuse an image that a later tool creates.
Live 1.x streams retain source-local status evidence before deduplication to
identify witnessed delayed idle aliases. Idle payloads without that evidence,
including after a same-source busy/retry, remain ambiguous and use the normal
completion fallback; universal stale-alias rejection is not guaranteed.
Completed stored V2 text still finalizes image syntax immediately: existing
files can be captured before another tool changes them, while missing files
keep their execution-end retry.
Syntax-only completion also preserves a history-seeded reply's start time;
the first delta observed after reconnect is not authoritative creation evidence.
Claude uses native turn-end records rather than text-block completion: completed
turns stay terminal, while a live turn retains its pending visuals across history
pages. Pending visuals loaded after the live subscription starts also receive
the turn-completion retry; they do not require a manual history reload.
Claude snapshot turn liveness is frozen with its native text and cursor before
the asynchronous handoff, so later completion cannot prematurely finalize an
unfinished SVG prefix in that snapshot.
Retained projection rows follow ordered turn-completion events rather than
producer-token lookahead, so queued closing frames cannot seal an earlier prefix.
Streaming shorthand references can preview once their already-terminated
reference definition resolves and following syntax or a native text end makes
the interpretation unambiguous. A trailing `![label]` remains provisional while
the next streamed text could still add an inline destination. Native OpenCode
text end can flush that preview before a tool finishes without consuming the
missing-file retry reserved for turn completion.
Claude's native text-block completion likewise finalizes image syntax without
finishing the turn or consuming a genuinely missing file's completion retry.
OpenCode step failures that can retry also leave pending visuals live; only the
actual execution end consumes that retry. Failure messages still appear normally.
Hub reconnects also reconcile visual updates missed at a terminal cursor. If a
replay's promised update never arrives, bounded recovery requests a fresh
snapshot rather than leaving the image pending indefinitely.
This includes recovered subscriptions deferred by the stream URL limit when
both the browser and Hub have been updated to the Hub revision 15 contract;
older Hubs may ignore that intent. A caught-up reconnect without a matching
visual-resync trailer stays ready without refetching the conversation snapshot.

If a captured image cannot decode or its preview cannot load, chat shows an
explanation and retains its reference. SVG Source and Copy source remain
available. Browser preview failures do not recapture the workspace file.

**Latest** shows whenever the conversation is not at its end, and is filled
while there is something you have not seen. It stands in a strip of its own
between the transcript and the composer, so it covers no text. On touch devices, tapping it while
drafting returns to the newest messages without changing your draft or
dismissing composer focus.

Uatu supplies brief presentation guidance to its managed agent sessions
through native instruction mechanisms. This does not rewrite your prompts,
edit repository instructions or global configuration, or change tool
permissions. Agents still choose when a visual is useful.
Claude Code receives it from a session-scoped SessionStart command hook
(exec form, no shell: `printf`, or PowerShell on Windows) passed as flag-tier settings, so it arrives on
startup, resume, fork and compaction alike; the guidance for Uatu's own
tools (such as `uatu-render`) follows it in the same hook. Hooks from your own
Claude Code settings still run alongside it.
OpenCode hints are best-effort: an unmergeable inline configuration or unwritable
guidance state logs a sanitized warning and leaves native startup/configuration
validation to OpenCode. Startup also performs bounded cleanup of guidance owned
by processes proven absent; live and unknown owners are retained.
Antigravity gets no such guidance: ACP has no channel for system
instructions, and adding it to your prompts would change the conversation
`agy` records. Images it writes in Markdown still render under the same rules.

## Access And Authority

Users authenticate to the hub. Behind it, each workspace child requires
its short-lived workspace credential for Chat reads and mutations, and a
same-origin request for mutations. The hub brokers that credential, so it
never reaches a browser. Chat HTTP is proxied under `/s/<workspace-id>/`;
conversation and inventory updates reach the page over its one live stream
(`/api/hub/live`). The hub does not expose any loopback agent service.
Hub users share the authority of the operating-system account running the
hub.

An agent can read files, execute commands, and modify anything that the
daemon's OS user can access. uatu workspace membership and an agent's
permission prompts are not an OS sandbox. Claude Code's
`bypassPermissions` mode is not offered unless the workspace operator
explicitly enables it. Do not give mutually untrusted users access to one
hub account or daemon user. See [Self-hosting](./SELF-HOSTING.md) for the
complete trust model and network guidance.

## Troubleshooting

- **An agent is not installed:** its executable was not found on the
  server process's `PATH`. Verify it from the service account and restart
  the workspace after correcting `PATH`. The other agents keep working.
- **OpenCode could not start:** run `opencode serve --hostname 127.0.0.1
  --port 0` as the daemon user and inspect its diagnostic. Check
  executable permissions, configuration syntax, and service-manager
  environment.
- **Claude Code could not start:** run `claude --version` as the daemon
  user; the Chat diagnostics panel carries the probe's captured output.
- **Antigravity could not start:** run `agy --version` as the daemon user;
  the Chat diagnostics panel carries the probe's captured output.
- **Antigravity is not logged in:** run `agy` where UatuCode runs and sign
  in. The notice clears at the next conversation listing, retry or prompt,
  without a restart.
- **Installed version is not compatible:** upgrade the agent, then use
  Retry on its unavailable panel — a retry restarts only that agent.
- **A prompt fails or no model is available:** run the agent directly and
  verify its provider authentication (`/connect` and `/models` in
  OpenCode; sign in again in Claude Code). Provider failures do not
  disable Preview, Files, Search, Terminal, or the other agents.
- **A conversation is missing:** sessions are filtered to the canonical
  first root. Confirm the agent created the session in exactly that
  workspace directory.
- **Chat reconnects or requests resync:** a brief disconnect replays
  retained events. A workspace restart or a long retention gap requires a
  fresh history snapshot automatically; completed agent history is not
  deleted. OpenCode 2.x has no native event replay: recovery reads history
  after subscribing, reconciles exact native revert-boundary exclusions,
  and requests a fresh view when that boundary changes. Missing rows in a
  history page alone never authorize removal. Recovery does not replay a
  prompt or resume paused work.
- **History loads but worker details are missing:** unavailable child-session
  checks do not erase the parent's transcript. Child details still need verified
  ownership, and missing details do not mean that work finished. A later
  successful read can restore them.
- **A scheduled wakeup never fired:** a row that reads as lost means the
  workspace stopped or the process exited before it fired, so ask the
  agent to schedule it again. A row that reads as paused fires again once
  you prompt the conversation. A row that reads as cancelled was removed
  by the agent, or by you through Cancel or Release; uatu blocks it even
  if the agent's `CronList` still shows it.
- **Hub Chat is unauthorized:** sign in again and verify the workspace is
  running. Do not proxy a child session directly or rewrite its base path.

## Vocabulary

Three words, three meanings. They are used this way in the UI, in the
specs, and in the route table.

- **agent** — a program Chat talks to: OpenCode, Claude Code or
  Antigravity. Every
  conversation names its owning agent, and conversation ids are
  agent-qualified on the wire.
- **mode** — how an agent is asked to work: OpenCode's Build and Plan,
  Claude Code's permission modes (`auto`, `default`, `acceptEdits`,
  `plan`; `auto` is the declared default a fresh conversation starts in),
  Antigravity's `default`, `accept-edits` and `plan`.
  Listed per agent at `/api/chat/modes?agent=...`. OpenCode calls these
  agents on its own wire; uatu does not, because the word is taken.
- **subagent** — an agent the agent spawned inside a turn. What the
  pinned bottom track shows, and what opens as a drill-down transcript.

An agent declares what it can do, and Chat presents a control only when
the capability behind it is declared. A capability is declared positively:
it is in the agent's list, or the agent does not have it. There is no
"false" and no "unknown", so an absent control means the agent cannot do
that thing — not that it failed, and not that it is empty.

## Scope

OpenCode, Claude Code and Antigravity are the agents currently declared.
Antigravity is reached through the Agent Client Protocol (ACP), as a client
of `agy acp`; Chat is not a general ACP client for other agents. This
integration does not implement Codex, session sharing, or a native SwiftUI
chat renderer, and it does not import Claude Code sessions recorded under
other working directories. Another agent may be added behind uatu's
normalized API; each agent's own provider support remains configured and
authenticated through that agent.

Chat surfaces the models each agent has available — OpenCode's configured
providers, Claude Code's model catalog with per-model effort levels,
Antigravity's models with their thinking levels — and
offers each agent's own slash commands. Neither adds a provider or
credential of its own: authentication stays with the agent.
