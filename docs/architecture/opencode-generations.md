# OpenCode generations

**V2 native background work.** The provider declares `background-tasks` and
`background-blocking-work`. The manual background API remains, but chat has no
Continue button or disclosure. Only the existing authenticated Hub policy can
automatically follow an accepted steer with backgrounding; standalone gets no
replacement UI. Native `question` awaits `Form.ask`, not `Job.block`, and is not
detachable by `Job.backgroundAll`. Unanswered foreground questions keep their
execution waiting while detached children can continue; child questions retain
their existing parent mirroring. No automatic form cancellation is introduced.
Shell removal and queued batch-wake confirmation use an in-app dialog, with
Cancel focused and layered Escape. Shell targets are revalidated on acceptance.
If settlement removes the invoker while confirmation is open, focus returns to
the surviving inspection action before falling back to the composer. Pointer
invokers are captured explicitly because WebKit need not focus clicked buttons.
Touch preserves composing focus through worker actions. Its disclosure remains
in the bottom in-flow dock across keyboard/viewport changes, never implicitly
promoted to a top overlay. Active rows use two lines for title and reported
agent/model/cumulative usage; Stop stays 44px with 8px separation. Settled rows
remain dense. Desktop and touch share one canonical worker card, not duplicate
tracks. Touch remains deliberately collapsed by default; desktop auto-opens a
new visible working/unknown batch unless the user collapsed its current batch.
Pending follows the same desktop policy for any entries, including paused ones.
Per-conversation choices survive reselection independently for each UI mode;
settlement leaves current expansion alone and permits the next desktop batch
to open. Disclosure policy follows UI mode, not pointer-density media queries.
V2 reserves the parent Stop footprint
before workers appear; worker controls have horizontal and vertical 0.5rem gaps.
`opencode/v2/background.ts` folds successful tool launches and authenticated
synthetic results into independent worker occurrences. Launcher tool rows keep
their costs and success; `toolUseIds` aliases join one worker, and `resultId`
deduplicates pending/delivered/stored reports. Reused children are correlated
only when execution boundaries disambiguate them; otherwise the readable
result stays separate and affected work is uncertain. A settled report renders
after its correlated launcher even if its retained start timestamp predates it.
V2 prepares canonical envelope, launcher and notification facts once, before
ownership-verification awaits. Normalization, child-reference discovery,
background folding and Stop consume that same preparation. Native launcher
clocks, worker kind and owning-message identity remain separate from display
fallbacks; progress or lagging history cannot erase a known supersession.
Consumed replay requires retained identity, stamp, semantic fingerprint and an
occurrence link, not merely an old-looking timestamp.

Complete history reconstructs verified child execution intervals before applying
later idle boundaries to unresolved work. Launcher timing bounds an admission
window, not an exact job start: `time.ran` precedes permission approval, while
accepted-running tool success (`time.completed`, or its native success-event
clock) bounds admission from above. Input-content order can differ from call
order. Aliases require complete child history placing both windows wholly within
one interval, with distinct native start coordinates. A boundary strictly after
one complete window and before another invocation's native start preserves their
separate occurrences, rather than superseding by content position. Excluding the
later invocation does not require its acceptance clock and does not prove aliasing.
Missing, tied, reversed or boundary-straddling windows cannot supply this proof.
This history-only exception preserves parent transcript order; live supersession
and retained control revocations are unchanged.

Activity recovery is independent of Stop authorization. A fresh, complete,
workspace-owned agent transcript plus active-session inventory can verify the
single unambiguous running occurrence after any stream reconnect. Finished
occurrences do not compete with that current run; ambiguous running occurrences
still do. Missing child history, foreign ownership, a later idle boundary,
or retained live contradictions still withhold Working. Shells retain their
cold-start generation fence because their history cannot reconstruct equivalent
execution intervals. None of these activity reads restores revoked Stop proof.
Before granting history-only Working, recovery also consults the existing scoped
execution ledger, even when no launcher was retained. An observed end at or after
the admission window's lower bound, or a later distinct execution starting beyond
its upper bound, vetoes attribution of active-session membership to that launch.
Scoped native boundaries observed before the first child ownership read are kept
in the bounded pre-ownership store described below, outside the shared budget
until the child becomes a worker, without admitting a parent/child association.
A committed child revert cannot erase this already processed counterproof.
An ordinary reconnect keeps it; only replacing a saturated ledger discards it.
The old row becomes activity-unavailable with no invented outcome/end clock or
new Stop authority; its execution clock does not restart. Boundaries before a
new admission, unrelated/foreign events, a first execution starting after
background admission, and exact start replays do not create that veto. This is a
read of the existing bounded ledger and its pre-ownership store, not another
observation cache or buffer.
Distinct-start counterproof keeps the greatest observed native start clock (or
an unknown-clock veto) in one scalar inside the existing ledger record. An older
start replay may not erase that negative evidence or revive the old execution;
the scalar never supplies a positive start, end, outcome or Stop timestamp.
Outcome/activity attribution retains up to 128 distinct native start-proof
digests with their clocks per child in that same byte-budgeted record. Full
proof identity includes native ID, clock, durable coordinates and semantic
fingerprint: equal clocks alone do not make two proofs a replay. Replays coalesce;
exceeding the cap
leaves a sticky attribution-only unknown rather than discarding an intervening
start. A later start beyond an outcome cannot erase an earlier start inside
its interval. Start comparisons use the candidate admission's preceding scoped
observed/transcript end, not the globally earliest start. The first start in
that interval remains compatible with admission, including a delayed first
start; multiple distinct starts in the candidate interval veto uniqueness even
inside the admission window, before launcher acceptance returns. Without an
enclosing boundary, starts before this admission alone do not compete with it;
the existing scalar remains conservative. Unknown clocks and caps fail closed.
Transcript interval context is veto-only: it never enters live execution,
ownership or Stop ledgers. Cold read leases retain only one interval lower-bound
scalar per scoped child. Admission clocks are required to compare scoped observed
start/end counterproof, not as an additional positive activity prerequisite when
no such counterproof exists. Fresh owned history plus active inventory can still
establish cold activity in that case; it does not establish Stop readiness.
Unknown observed starts and retention gaps remain conservative.
A captured activity source that merely read a prior typed idle does not gain a
blanket execution-event fence for the new admission. Historical outcomes use
the separate session-counter publication rule below. Aggregate ledger saturation
still withholds inferred outcomes, not independently covered control/history recovery.

Exact retained start proofs, including nonconsecutive replays, coalesce without a live
occurrence or pending binding. Changed identity, clock or payload is not replay;
deduplication grants no ownership, new occurrence or Stop authority. Capped
proof digests remain deny-only through ledger retirement; no native proof bodies
or additional event log are retained for multiplicity.

Cold Working also requires absence of competing unclassified same-child agent
invocations in the complete parent history, including hidden calls. Requested
child identity is deny-only and never authorizes child IO, a worker row or Stop;
reported child identity takes precedence. Calls disjoint before the candidate's
preceding child end do not compete. Exact launcher restatement is not another
invocation. An ambiguous active child can remain session-active, not Working.

**Report-free outcome publication.** `opencode/v2/session-changes.ts` maintains
one change counter per observed session. A source captures the parent counter
before its first native request and each child counter before that child's first
ownership/history request. Complete history, session-record, inbox and active
membership facets initialize without a bump; subsequent differing observations
advance the counter. New or changed native stream deltas advance it too.
Identical already-known observations do not. This rule uses observation order:
even a differing older or ownerless response can withhold inference, without
gaining authority to replace a newer cache value.

At final synchronous publication, the optional source-guard operation
`projectInferredOutcome` compares the parent and child counters for each
report-free inferred terminal row. Mismatch projects only that row as Unresolved
(`status: "running"`, `stateUncertain: true`, `outcomeWithheld: true`) and
nondismissible. It does not fail the parent read or trigger an automatic retry.
The adapter repeats this per-item projection at publication. `isCurrent` and
`retain` continue to own the separate ownership, activity and bounded-lifetime
contract; explicit parent reports and independently verified activity/Stop do
not derive authority from the counter.

Parent history can finish while children stream, but historical inference
requires an unchanged observation window. Even ordinary new output can withhold
an otherwise unchanged old idle outcome. This deliberately conservative rule
replaces selective outcome counterproof and transfer/retry machinery. The store
keeps digests only: four complete facets and at most 256 delta facets per
session, with a normal 8192-session capacity plus live read pins. Pins prevent
eviction from resetting a consumer's counter; release ends their lifetime.

Covered same-execution Ended activity without a result also withdraws an older
report-free inferred outcome. It preserves the native end clock and legitimate
dismissibility unless `outcomeWithheld: true` independently forbids dismissal;
it creates no result, running clock or Stop authority. Sparse updates cannot
erase the withheld-outcome barrier. A fresh authoritative terminal result can
replace or clear it, including when the previous activity was Unavailable or Ended.

**Native-history reuse has one qualification owner.** The OpenCode-v2-local
`opencode/v2/native-history.ts` module owns complete native transcript reads and
the inbox/record observations that qualify their pending and installed reuse.
Its interface hides mutable qualification metadata. The unchanged shared
`HistoryReuse` helper supplies bounded storage, coalescing and cancellation;
other providers retain their existing helper contract. Worker attribution,
observation counters, activity, ownership, Stop and dismissal authority remain
outside the module.

Relevant contradictory native observations can deny reuse even when their
requests began earlier. They cannot replace raw history as newer truth, grant
report authority or start IO. An installed parent entry compares inbox reports
against its actual native launcher/report scope: unrelated, prelaunch and
already-covered reports remain quiet. Pending entries lack that scope, so a
positive parent-scoped response or overflow can conservatively retire their
installation slot without creating a worker outcome. Existing healthy waiters
still finish; a later independent reader may load current native history.
Exact terminal replay identities, like starts, remain in the same serialized,
aggregate-budgeted execution ledger across negative-only retirement. Up to 128
distinct terminal identities per session are recognized; overflow makes that
session's own ends unknown, which is sticky and withholds its activity, outcome
inference and Stop basis without touching other sessions. Live retention keeps
one tally of distinct end identities, proof keys plus the clocks of ends without
a proof, so ends with and without proofs share the one 128-end cap. The cap keeps
per-session memory bounded, and reaching it fails closed. A complete-history
fold keeps every transcript end. Both ledgers record execution boundaries only for a
known or possible worker: a verified parent, an observed birth with a parent, a
task, or retained boundary evidence (a start alone never makes one). A
top-level conversation's turns and a read-only session lookup add nothing to
either ledger. Any other session's boundaries go to a pre-ownership store
outside both budgets, kept in the ledger's own per-session form: distinct start
proofs and clocks, end clocks and terminal identities, each up to 128 before
that session's own starts or ends become unknown. A live boundary without a
usable native proof is kept as an unknown start or end count for Stop admission
only, so it still withholds a later Stop basis as main's control turn note did,
without changing activity or outcome inference. Cold-recovery and replay
queries read the store for a session the ledger does not hold, so task 5.30's
vetoes, distinct-start counting and retired-start binding behave as if the
boundaries were in the ledger. When the session becomes a worker, live or by a
history reconciliation's ownership verification, its evidence moves into the
ledger and counts against the shared budget from then on; that move asserts no
ownership. The
control ledger does not note those turns. Stop admission instead applies the
store's counts and latest proofs as main applied its turn notes: a consumed or
historical proof is skipped, any other revokes, and an unknown count leaves
admission unresolved. The store holds at most 4,096 sessions and 1 MiB of
serialized payload. Over the byte cap, the least recently active full session is
compacted to a marker whose ends and start clocks are unknown, a few hundred
bytes that stay exact, fail-closed evidence for that session; a full session
costs about 1.5 KB after one turn and up to about 32 KB at 128 turns. Compaction
also comes first at the session-count limit. Only a marker is ever dropped,
oldest first, and only when compaction cannot bring the store within its caps. A drop sets a sticky loss
flag: any agent worker without a birth observed in the current subscription has
unknown ends and starts, across ordinary reconnects, until the ledger is
replaced after saturation. Workers born live and shells, which have no execution
boundaries, are unaffected. A parentless owned record, from a lookup or a
listing, proves a session top-level and removes it from the store without loss.
The store retires with the ledger, survives an ordinary reconnect, and is
replaced only with the ledger.
Replaying an
earlier observed terminal after a later one cannot revoke a current lease or
bind that proof to a new occurrence.

Qualification belongs to the cache entry before any worker consumer exists.
Record visibility and native transcript contradictions affect pending as well
as installed eligibility; retired native replies are still observations, not
permission to install over a replacement. Entering staging can retain complete
raw history, while changed/cleared staging may represent removed content and
deny reuse. Older contradictory replies remain deny-only and never replace a
newer visibility baseline. Equal and disjoint observations preserve reuse.
Metadata follows entry lifetime rather than a separate session ledger; eviction,
generation invalidation and disposal retain their existing storage behavior.

A reload can itself change an observation counter. For example, an old Succeeded
reply may deny a cached Failed transcript; the independent Failed reload crosses
the captured counter window and therefore withholds. A separately initiated
quiet read can then recover Failed. Cache qualification does not move captures,
invent native payloads or automatically retry to obtain that result. See
`docs/adr/0001-native-history-reuse-qualification.md` for the accepted trade-off.

Stream retirement strips the existing worker ledger down to negative execution
continuity instead of discarding it. Scoped end boundaries, start-clock vetoes,
unknown-clock/retention gaps and exact execution replay tombstones survive across
subscriptions of the same provider. Ownership, births, tasks, invocations,
requests, outcomes and occurrence/pending bindings do not survive. Replay proof
identity is deny-only and cannot supply activity, execution timestamps or Stop
witnesses for a new generation. Current history/inventory can still establish
unrelated or compatible new-admission cold activity without borrowing live proof.
Retained starts are explicitly retired and excluded from positive unbound-start
admission when a launcher is restated on a later subscription. Exact old-start
replay stays negative; a distinct current-subscription start remains eligible for
ordinary activity binding, without restoring Stop across the observation gap.
The same entry/byte accounting includes the retained control ledger; apart from
the bounded pre-ownership store above, no second counterproof cache is created. Aggregate saturation stays fail-closed for the
rest of that subscription and the disconnected gap after it; the next
subscription replaces a saturated ledger with a fresh one, and scoped recovery
reads supply authority from then on. The observation gap also ends the control
ledger's projection-loss latch: a worker born after the gap can gain Stop again,
while a pre-gap worker stays unavailable. This replaces task 5.54's sticky
saturation, as the maintainer's review of PR #625 requested. Disconnected reads
consult the stripped ledger too. Provider disposal releases
it; workspace/provider instances never share it.

Cold activity publication has a separate native active-inventory dependency.
After parent history declares its bounded child scope, recovery starts the
existing active-inventory read and retains only one ordered membership bit per
scoped child on the existing source lease. A newer inactive observation marks
only dependent cold activity unavailable and revokes an already returned cold
activity lease. Request order protects newer evidence from older overlapping
responses; cancellation is checked before observation. Unchanged membership,
other-child changes and independently live controls do not borrow this cold
authority. No global inventory snapshot, extra read, outcome or Stop proof is
retained. Starting inventory after scope declaration trades some read
parallelism for bounded pending-read counterproof without a workspace-wide buffer.

Pending notifications are folded after stored messages, not necessarily in their
native chronological order. During complete-history recovery, a dated report
cannot invalidate an occurrence whose launch begins after that report. It may
settle its eligible earlier occurrence; undated reports remain conservative.
Covered Running/session-active evidence can withdraw a report-free historical
completion under the same row/task/type/child and proven execution-alias checks
as Working evidence. Session-active does not restart an execution clock, grant
Stop, or remain dismissible as a terminal outcome. Explicit reports and changed
executions retain their precedence and identity boundaries.

A bare idle boundary alone never completes a worker.
Exact terminal-event replay is recognized from its retained native proof even
without a retained worker occurrence. ID, clock, durable metadata and semantic
payload must still match. Replay grants no ownership/outcome/Stop authority and
cannot settle a newly admitted occurrence. Missing proof retention after saturation
does not suppress a potentially new boundary; recovery remains conservative.

Native child idle records
with an explicit `succeeded`, `failed` or `interrupted` outcome can recover the
corresponding terminal status when a parent notification is missing. This requires
complete scoped child history and exactly one occurrence whose entire admission
window lies after the previous idle and before this first enclosing idle.
Missing-clock, tied, straddling and already-terminal competing occurrences still
block attribution. Unknown outcomes remain boundaries only. This history-only
fold also uses scoped observed execution ends that survive transcript reverts
as veto-only interval boundaries. Matching observed/transcript clocks are not
counted twice, while duplicate transcript clocks remain ambiguous. An earlier
observed end or a distinct start separating the admission from a later outcome
vetoes that outcome; a matching unique terminal can still settle its admission.
An undated observed end leaves a sticky unknown-clock veto in the existing
budgeted ledger record. These extra boundaries and retention gaps apply inside
outcome inference only, not the shared control/admission or visibility fold.
They cannot suppress compatible ended activity or independently covered Stop
recovery after unrelated projection saturation. None of these retained events supplies a positive
outcome, report timestamp or Stop proof, and explicit parent reports retain
precedence. This history-only attribution counts the complete native parent's
competing occurrences even when
a staged parent revert hides their rows. Prefix visibility cannot turn an
ambiguous child outcome into a terminal result; launches proven to belong to
separate child intervals or other children do not compete for that outcome.
Foreground subagent invocations also supply negative interval evidence for the
same owned child, without becoming worker rows or outcome targets. Pending or
running calls that only request that independently owned child are veto-only
evidence too: they establish no ownership, requested-child reads, rows or
controls, and a reported accepted child takes precedence over requested intent.
The complete parent history supplies these vetoes even for hidden invocations.
Publication then applies the session-counter rule above, rather than selectively
revalidating individual inferred outcomes.
Stored parent report clocks describe delivery, not the child's execution end.
A report delivered after multiple runs cannot be assigned by excluding all but
the latest admission. Otherwise ambiguous reused-child correlation requires a
unique exact match to a terminal child response within an unambiguous owned
execution interval. Missing or duplicate matches remain uncorrelated; matching
descriptions, aggregate child success and delivery order supply no identity.
The adapter also retracts an already cached history-only completion when the
covered complete source returns the same qualified execution as unresolved.
That replacement clears stale terminal fields instead of merging them back.
It also accepts covered Working/Needs-answer evidence after a committed child
revert removes an inferred end, restoring running state, progress and the
execution clock. Missing Stop proof does not negate that activity authority.
Explicit parent reports and terminal updates received during the read retain
their existing precedence; an unguarded provider or ambiguous identity supplies
no such replacement authority.
Automatic scheduler admission uses that same exact-execution, report-free
replacement predicate under its source and row-change fences, rather than
allowing sparse upsert merging to retain a revoked inferred completion.
This fallback invents neither result text nor a parent result ID. A fresh scoped
child record supplies outcome visibility: only typed outcomes in the visible
prefix can settle work. A staged suffix is not positive evidence; clearing it
restores eligibility, while committing removes it. Complete stored boundaries
still supply conservative admission/control vetoes. Unavailable ownership or
visibility withholds inference. The counter projection governs inferred-outcome
publication; native request ordering still protects the separate activity guards,
while relevant contradictory observations can deny raw-history reuse regardless
of request start order. Existing ownership, stream-generation and Stop fences
remain required. See [Worker dismissal reads](../worker-dismissal-read-architecture.md)
for the bounded counter contract and Hub/browser persistence boundary.
When a returned result still relies on history-only activity, its source also
retains that publication dependency. A later owned terminal event or ordered
child-history or parent-launch counterproof revokes the returned guard, including while an
automatic recovery awaits interactions. Before return, deny-only activity
withdrawal still permits fresh outcome folding; retained live occurrences keep
their independent current-lifecycle projection and Stop rules.
That activity dependency also covers a distinct execution start with no observed
end. Its existing child slot retains the exact immutable cold occurrence, so
processed starts are checked against the same admission predicate as a fresh
recovery, not every launcher ever seen for that child. Before return, a
contradicting start withdraws Working without blanket control-read invalidation;
after return it revokes the activity lease through scheduler admission. First
late starts, exact replays, text noise and unrelated/foreign events do not create
this veto. The slot keeps its existing read lease/deadline and child scope; no
event log, global cache or new positive/Stop authority is introduced.
When fresh covered evidence withdraws a published report-free outcome, the
adapter matches intersecting proven execution alias sets, not just their sorted
primary IDs. Row/task/type/child checks and explicit-report precedence remain
required. This identity match cannot supply a Stop basis.
If a compatible retained alias cohort grows while an older row is awaiting
publication, the older row stays inspectable with activity unavailable. Neither
activity nor Stop projection borrows the newer cohort's valid basis.
Native-read and SSE parent-launch counterproof protect returned cold activity.
A source with already observed launch
counterproof cannot acquire new history-only activity publication authority.
The parent-launch baseline is registered before the first child ownership await.
Each read owns its baseline from native parent-history consumption through its
visible/full folds and publication; an overlapping older response cannot assign
facts to a newer read, even when transcript transport is shared.
An overlapping response that abstains is not promoted to a new native
counterproof baseline against later reuse of the newer observation. Direct
child-history owners retain their own ordered observations for the same rule.
Launcher events received before that initial response are buffered on the read and compared when
its inventory becomes known. The deny-only buffer coalesces exact replays and is
limited to 256 facts / 64 KiB of serialized UTF-16 evidence; saturation withholds
dependent history authority rather than granting ownership or Stop authority.
Changes observed there remain deny-only until activity authority is used:
unverified launch intent grants neither ownership, child reads nor Stop,
and collecting counterproof alone does not invalidate unrelated control reads.
Activity-only child observation also remains continuous before return, including
the final parent lookup. Ordered idle counterproof is retained during that
window without blanket invalidation of prepublication Stop reads; acquiring
history-only activity authority checks the retained counterproof.
The cold native-read dependency is registered when the fold captures Working,
before that final lookup, but capture is not publication. A newer inactive
inventory downgrade cannot hide ordered child-history counterproof by removing
the row from the later Working scan. A stream boundary received before return
instead withdraws pending Working and retires that pending capture without
blanket-invalidating the control read. The final visibility fold may consume
the actual outcome under its own source. Already-published activity still
revokes on a relevant stream boundary; that publication fence is not relaxed.
After return, the same change revokes the retained publication dependency.
Staged-parent visibility rereads own an additional bounded source lease, since
their visible/full-history folds can first consume an outcome after the inventory
source is captured. That lease is published to source observers and checked
alongside inventory authority before returning the reconciled workers.
Automatic background recovery retains those same sources while its concurrent
permission and question reads finish, and validates them again at projection
admission. One cycle owner uses the covered-history deadline (25 seconds by
default), starting when native source evidence transfers rather than during
queue/ownership IO; completion, error, cancellation, reconnect and retirement
release its leases. Cancelled transports still drain before another read takes
their scheduler slot. Identical pending-notice enqueue replays are checked by
normalized content, not delivery clocks; changed payloads and delivery/removal
still revoke the source. Superseded evidence cannot publish activity or consume
recovery progress. Report-free outcomes also pass the final counter projection;
compatible output can proceed without preserving historical outcome inference.

Explicit reports remain readable when their occurrence is ambiguous; in particular, a report before or tied to a
known accepted-running success cannot settle that launch, and an ambiguous
admission window cannot justify report assignment. A unique explicit report may
still settle a legacy launch without a recorded acceptance clock, but missing
clocks never prove aliasing. An old result cannot settle a newer run, and an
aggregate successor name cannot select an arbitrary worker.
For complete-history subagent reports, `historicalReportSeparated` excludes an
older admission only when two distinct native end boundaries at or before the
report prove its whole window lies before the earlier boundary. One end alone
cannot distinguish a delayed older report. A missing first report therefore
need not make a later uniquely attributable run uncertain; unknown, tied,
straddling or overlapping intervals still abstain.

Live projection correlation and control evidence share a bound of 8,192 entries /
4 MiB of conservative serialized UTF-16 payload, not a heap guarantee.
The provider-lifetime control cohort uses up to 2,048 entries / 1 MiB within that
aggregate, including sixteen-guard / 128 KiB admission headroom.
The byte ledger serializes only inserted or changed entries, subtracts their
cached sizes on replacement/removal, and includes JSON escaping and collection
overhead; unrelated events do not rescan retained history. Projection saturation
discards disposable correlation records and latches read-only recovery until the
next observation gap, without clearing retained control proof or known
revocations. The control cohort's own capacity closure stays sticky. Healthy retained targets
can remain controllable without reconnect. Missing, revoked or overflowed proof
uses the existing uncertain state and withholds Stop consistently in live,
history and reconciliation results. Target-specific unavailable stubs prevent
silent readmission; reconnect does not erase them, and unretained targets may
remain unavailable for the provider lifetime. Disposal ends that in-memory
ownership lifetime. Complete-history folds are transient and precede pagination.

The first live inventory closes only after its relevant worker evidence reads
are complete. A failed active-state, shell-ownership, or child-history lookup may
still publish uncertain rows while admitting healthy siblings. Successful but
inconclusive inventory also stays incomplete in connected and standalone callers:
foreign shell ownership or an active listing that omits a running child cannot
authorize a transcript read already in flight. Unverified background-agent
references preserve this fence even when ownership filtering omits their rows.
Absence alone never settles a worker; explicit terminal results retain their
existing handling. A partial-inventory
marker in the existing bounded scope ledger survives read callers. While it is
pending, transcript-only reads cannot admit unretained targets or close initial
inventory; healthy retained siblings keep their controls. Control reads default
to transcript-only; inventory-capable callers explicitly opt in. Fresh inventory
recovery can positively verify unchanged targets and discharge the marker without
a repeated launcher event. Rejected read guards record this negative coverage
immediately, even without an active-read slot; they never grant positive proof.
Scope markers share the existing byte/entry budget. An overlong scope identity
closes new admission; marker-budget exhaustion falls back to a scope gap or global
admission closure. These fail-closed paths preserve healthy retained proof.
Per-read guards still track failures and concurrency.
Neither mechanism reopens completed inventory or clears observation-gap, capacity,
ownership, or unavailable-target guards.

Observation gaps retire existing authorizations without globally closing future
control admission. New post-gap targets require positive native birth and matching
invocation proof under the live-only, non-replaying subscription contract;
post-reconnect content snapshots alone cannot supply that proof. Existing
revocations and actual capacity closure survive reconnect. Background-shell
birth association also corroborates native command fingerprints, without
requiring equal tool/shell clocks. Command-rewriting native hooks may leave that
association unprovable, so controls remain unavailable rather than guessing.
Typed user-command shell notes remain separate from background control/report retention, and
unpublished prelaunch presentation payload is bounded to 128 entries / 256 KiB.
Disposable user-shell classification is bounded to 128 identities / 64 KiB;
unclassified delayed notes remain conservative. These subordinate stores remain
within the aggregate accounting and do not forget genuine worker contradictions
when presentation payload is evicted.

Native V2 history reads subscribe before recovery and merge projected changes
through a bounded change fence. Their snapshot cursor is taken after that merge
and recovery publication, together with the current configuration and concurrent
conversation renames. Large worker
rows already included in the snapshot therefore need not survive the replay
ring merely to attach its stream. Providers without this fence retain the
pre-read cursor so concurrent events are replayed rather than skipped.

`reconcileBackgroundTasks(parent)` reads complete history, all pending inbox
entries, verified child/active evidence and owned shell records. Unlike
Claude's authoritative live list, absence never means cancellation. The adapter
waits for the connected marker, fences recovery generations and live updates,
coalesces reads per parent and limits concurrent parents to four. Failed reads
retain backoff; unchanged successful-inconclusive recovery allows three reads
per external cycle, then parks bounded scheduling metadata outside the runnable
drain. Unrelated source activity can restart an exhausted cycle no sooner than
30 seconds after exhaustion, without polling in quiet sessions. Genuine new
worker evidence, explicit refresh or reconnect can restart it immediately.
The scheduling cohort has at most 2,048 active/queued/parked records. Eviction
carries exhausted deadlines into a scalar fallback instead of granting a fresh
budget. Retained native high-water fingerprints supplement projected-row progress
across removals and alias changes; source and read results use the same continuity.
Their separate per-record limit is 64 entries / 16 KiB serialized-entry payload,
at most 131,072 entries / 32 MiB across the cohort, not a JavaScript heap bound.
Overflow keeps a conservative knowledge-gap marker. These recovery-scheduling
records are separate from native worker-control authorization evidence.
Verified discovery progress may extend recovery, but omission/alias flapping
does not. Dirty updates use a 100 ms throttle and safe per-item fences instead
of discarding every in-flight result. Recovery updates workspace activity even for unselected
parents without making `ChatService.activity()` start a runtime. Recovery is
read-only; child results/hydration do not emit top-level success notifications.
Complete history uses the bounded provider cache only within a connected stream
generation; session events invalidate it and disconnected reads remain fresh.
Verified child parentage is reused in a connected-generation cache bounded to
8,192 entries / 4 MiB; dynamic execution, accounting and revert evidence remains
fresh. At most four underlying child-ownership SDK requests remain outstanding
per provider across stream, history and Stop validation. Capacity releases only
when the SDK promise settles, not when a deadline wrapper returns. Event child
verification shares a one-second deadline and stream cancellation; a failed
child check does not discard unrelated event content.
Concurrent ownership readers share the lookup, not its initiating caller's
deadline or expected parent. Each reader checks parentage independently; the
underlying lookup is cancelled only after its last reader leaves (or its
provider/stream lifetime ends).
Child execution boundaries also constrain unresolved worker occurrences: an
active child may belong to a newer foreground run, so it does not reauthorize
an old task. Stop revalidates fresh parent and child histories. Inventory
recovery reconciles pending child permissions/questions through the same
generation/dirty fences, preserving needs-answer without selecting the parent.

The explicit receipt-keyed `background` route calls `session.background` for
all eligible parent blockers, including shells, through the parent admission
lane. Worker Stop resolves a verified occurrence to child `session.interrupt`
with `resume:false`; shell Stop uses owned `shell.remove`. Shell exit/removal
is not terminal capture evidence: missing capture can produce error, while
confirmed completion and locally retained output are not rewritten as stopped.
Unknown dispatched outcomes resolve inside the receipt store and become
`operation_outcome_unknown`/409 outside it. Accepted/unknown deduplication ends
at settled TTL (default 15 minutes), capacity eviction or adapter destruction;
there is no persistent receipt or automatic replay. Native interrupt has no
atomic generation precondition. Isolated real-provider acceptance passed on
OpenCode 2.0.29/client 2.0.28, including mixed native worker/shell conversion,
stop scopes, notification wakeup and disconnected-result recovery. That prior
acceptance does not validate the new automatic Hub-steer sequence or current
prepared-event/control-cohort implementation against a real model/service.
Their current acceptance uses scripted fixtures and the pinned client 2.1.2
SDK with mock HTTP/SSE; it does not establish current native emission or
cross-session ordering guarantees.
Settled inspection strips show only the outcome and a link to the canonical
parent result, not another copy of its report. Task-list repaint restores the
focused surviving worker/action rather than leaving keyboard focus on the body.
See [Chat's limitations](../CHAT.md#background-workers-opencode-v2)
and the pinned source evidence in `opencode-v2-background-work/design.md`.

OpenCode 1.x and 2.x have different server APIs, and a workspace has whichever one its `opencode` on `PATH` is. `src/chat/opencode/opencode-service.ts` spawns `opencode serve` the same way for both (loopback, random port, one password under both `OPENCODE_PASSWORD` and `OPENCODE_SERVER_PASSWORD`) and decides the generation from the readiness answer, never from `--version` text or the binary's path: each probe cycle asks `GET /api/info` (2.x: `{ version, pid, urls }`) and then `GET /global/health` (1.x: `{ healthy, version }`), and the first well-formed body decides. A 2.x server answers every path it does not know — including the 1.x health path — with its web UI's HTML page and a 200, which is why a successful status alone is never readiness. The decision is fixed for that server's lifetime and carried on `OpenCodeConnection.generation`; `openCodeAgentRuntime` in `src/chat/opencode/agent-runtime.ts` picks the provider from it, and a restart decides again, so a replaced binary is served by its own generation without a workspace restart. The reported version is bare semver for both (`1.18.31`, `2.0.13`), so the generation is legible from the status object without a new field.

The two stacks live under `src/chat/opencode/v1/` (`@opencode-ai/sdk`'s `/v2` client — the 1.x SDK's second client, nothing to do with OpenCode 2) and `src/chat/opencode/v2/` (`@opencode/client`, all routes under `/api/…`, events on `/api/event`). They share a normalization core at `src/chat/opencode/normalization.ts`: 2.x's session event vocabulary is 1.18's `session.next.*` generation with the `next.` segment dropped, so the text/reasoning/tool/step/shell/revert/compaction state machines are one implementation keyed by the 2.x names, and each generation contributes a mapper for what it alone has — 1.x its cumulative `message.*` records and `question.*` family, 2.x its `session.execution.*` turn lifecycle, `session.usage.updated`, `form.*` (presented as structured questions, one per field), and `session.message.content.updated` restatements. The 2.x provider scopes workspace reads by directory and drops events carrying another directory's `location` before mapping, except for move membership.

**V2 moves.** `session.moved` names the destination in `data.location.directory`.
The envelope may name the old directory or omit the location entirely.
Departure withdraws local activity and invalidates the picker without a
synthetic completion or a worker mutation. An arrival needs a matching
`session.get` record for membership and parentage. Only a positive
`session.active` observation restores a live turn. Both reads share a
one-second deadline. The adapter checks the confirmed record against its
workspace and uses it for this frame alone, without another provider lookup.
Scoped background recovery checks workers separately. The move itself grants
no Stop authority.

The picker can list more conversations than the adapter remembers. Once
either 2,048-entry membership cache has evicted an id, a departure with no
retained record can trigger an extra scoped refresh. A child's departure
also withdraws mirrored permissions and questions, including those queued
behind a parent flush or captured by an earlier read. A new read after
return can establish membership again. A move during the first list read
excludes that session even if no picker has seen it yet. An older session
lookup cannot authorize Send now or restore a cached parent. If the
bounded departure history no longer covers the read, the caller needs
a fresh read, not retries with the old starting point.

With two independent OpenCode 2.7.0 servers sharing isolated storage in linked
Git worktrees, both `session.get` reads saw the new location and the destination
list contained the session. Only the server handling the move emitted
`session.moved` during the three-second observation window. For a turn held
at a local model stub, the source delivered the move after the step ended,
before `session.execution.succeeded`. Only the source reported the live turn.
Uatu does not relay these events between servers. A fresh list recovers
membership, not missed execution events.

**Commands, skills, and reload differ by generation.** 1.x's `command.list` folds skills in (`source: "skill"`) and `session.command` runs either. 2.x's `command.list` holds only config commands; skills are their own catalog (`skill.list`) and run as prompt attachments, the way OpenCode's own 2.x clients send an `@skill` mention. So the v2 provider lists the union (config command, then skill under its id, then built-ins, first name wins) and dispatches each slash name as the entry the adapter matched it to: `parseSlashCommand` returns the entry of the provider's own `listCommands()` answer, and the adapter hands it to `command()` as `listed` (built-ins are recognised by identity). An entry removed or shadowed after classification is still sent as chosen (and refused by OpenCode if gone) rather than falling to a same-named built-in; a caller that passes no entry gets a fresh catalog read. A skill goes out as `session.prompt` with `text: "@<id> <args>"` and `skills: [{ id, mention }]`, everything else as `session.command`. `/reload` is a v2-only provider built-in over `location.reload()`, reported through injected notices. Its success is not the `204`: OpenCode shuts the location down, answers, and rebuilds it after, so the provider waits (bounded, reloads one at a time) for the workspace's `command.updated`, `skill.updated`, `model.updated`, and `agent.updated` following its `location.shutdown`, and reports a reload OpenCode never confirms as unconfirmed rather than successful. A catalog read on the `204` would find even the built-in skills missing. The invoking client re-reads commands, models, and modes when that turn completes; any other open client re-reads them when it next starts a slash query or opens the configuration picker (the idle poll stops once an agent is ready, so it cannot carry this).

**Developing against both generations on one machine.** Homebrew cannot hold both (`anomalyco/tap/opencode-v2` conflicts with `opencode`: both install a binary named `opencode`), but the formula only unpacks a zip, and 2.x honours `XDG_*` for every path it writes. Keep 2.x off `PATH` and give it a private home:

```sh
mkdir -p ~/.local/opt/opencode-v2/bin
curl -fsSL https://opencode.ai/files/bin/2.0.13/opencode-darwin-arm64.zip -o /tmp/oc2.zip   # the URL the tap's opencode-v2.rb points at
unzip -o /tmp/oc2.zip -d ~/.local/opt/opencode-v2/bin/real
cat > ~/.local/opt/opencode-v2/bin/opencode <<'WRAPPER'
#!/bin/sh
V2=$HOME/.local/opt/opencode-v2
export XDG_DATA_HOME=$V2/xdg/data XDG_STATE_HOME=$V2/xdg/state XDG_CACHE_HOME=$V2/xdg/cache
exec "$V2/bin/real/opencode" "$@"
WRAPPER
chmod +x ~/.local/opt/opencode-v2/bin/opencode
```

The isolation is not optional: with default paths 2.x opens `~/.local/share/opencode/opencode.db` — the 1.x database — and applies migrations 1.x does not have. Config (`~/.config/opencode/opencode.json`) is shared by design. Credentials are not: run `opencode auth login` inside the wrapper (2.x keeps them in its own database and imports a `<data>/auth.json` only on its first run); do not copy an OAuth entry that both generations would then refresh. 2.x also ships free public models (`opencode/*-free`) that need no login, which is what the integration test runs on.

Then `PATH=~/.local/opt/opencode-v2/bin:$PATH bun run dev` serves the dev hub with 2.x, and the real-OpenCode integration test takes both binaries at once, each in its own temporary home:

```sh
UATU_REAL_OPENCODE=1 \
UATU_REAL_OPENCODE_V1=$(which opencode) \
UATU_REAL_OPENCODE_V2=~/.local/opt/opencode-v2/bin/real/opencode \
bun test src/chat/opencode/real-opencode.integration.test.ts
```
