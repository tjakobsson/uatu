# Personal chat state

## Personal chat preference state

`src/hub/personal-chat-preferences.ts` stores version-1 per-account policy in
`personal-chat-preferences.json` under the leased private Hub state root.
Missing records default ON/revision 0; unsafe, corrupt, unreadable or unsupported
files make the store unavailable. Serialized compare-revision writes prepare a
0600 temporary file, sync it, then atomically rename before publishing memory
state. A failed commit retains all prior account records, including OFF.
This is separate from Hub-wide preferences, per-workspace personal state and
device/browser storage.

Authenticated GET/PUT `/api/hub/settings/chat-preferences` select identity only
from the verified session, use no-store responses and a closed versioned body,
and reject stale updates with current own-account state. Cookie PUTs retain
same-origin checks. Settings refreshes on focus/visibility/reconnect and confirms
saves only after persistence. The workspace switcher links to Settings.
Eligible workspace mutations resolve the initiating account's current
policy server-side; browser storage/display is not policy authority.

The local backend now generates an independent 256-bit policy secret and fresh
instance identity per spawn. A dedicated private descriptor (separate from
lifetime stdin/stdout) first requires the child's non-secret readiness marker;
old/non-consuming children receive no secret. Early CLI initialization consumes
and closes it before runtime/tool startup. The listening child answers a bounded,
domain-separated challenge at its base-path internal proof endpoint. Only a
verified proof gives the session link its signing authority, held in the link's
closure (`session-contract/link.ts`); Hub code can ask the link to sign but
cannot read the key. Missing,
invalid or timed-out bootstrap/proof leaves explicit unavailable trust, including
with a null terminal token; workspace credentials never seed this authority.
Stop/exit/replacement withdraws trust and clears key buffers. Source and compiled
children use the same protocol. The authenticated proxy strips reserved caller
headers and signs only prompt/delivery/send-now actions, binding account scope,
preference revision, instance, workspace, canonical action path and body digest.
Child verification adds request-local `ChatActionContext` to qualified service
dispatch; existing primary authentication/origin/ownership gates are unchanged.
Untrusted children receive no unsigned principal: the Hub adds neutral
automation-unavailable feedback to accepted steer results instead.

In degraded mode, `proxy.ts` supplies a separate opaque operation-receipt token,
derived using a Hub-private per-running-child random key and the authenticated
account/action/request ID. The body keeps its original correlation ID. This
token is an untrusted idempotency namespace, not principal or policy authority:
the child passes it separately from verified `ChatActionContext`, after all
existing access gates, and it can never enable automation. Caller-reserved
headers are stripped; tokens are absent from shared replay. A bounded Hub
receipt cache retains the first degraded feedback decision (1,000 entries,
512 KiB, up to 15 minutes from the proxy decision). Losing either that snapshot
or the adapter receipt ends composite replay protection; neither is durable.

The adapter retains the first policy and primary/follow-up result in an
account-scoped composite receipt, holding the existing parent admission lane.
After acknowledged admission/resume and pending-state commit, fresh scoped
blocker evidence can authorize one internal background-all call without
recursive lane entry. Primary uncertainty skips follow-up; bounded waits and
late read-side reconciliation never add delayed mutations. Follow-up refusal
or uncertainty preserves the accepted message. Receipts are memory-only,
bounded by count/bytes and settled TTL; expiry, eviction or adapter/process
restart ends protection, with no automatic reload/reconnect replay.
Native steer/resume unknown retention is independent of policy context. Queue
conversion/Send now browser transport failures and 5xx retain page-local
uncertainty and recover read-only without disturbing the composing draft.

`CompactDisclosure` in `compact-work.ts` owns Workers and Pending disclosure
policy in a page-local, 200-conversation cache with separate desktop/touch choices.
Touch starts collapsed. Selected desktop UI mode opens each new active-worker or
nonempty pending batch; deliberate collapse holds until that batch ends, and
settlement never forces collapse. Finished-only history is not a new batch.
Native DOM state is observed before repaint so a human toggle cannot be
overwritten while its deferred event is pending; matching programmatic toggle
echoes and mode changes do not create user choices. Null selection during refresh
does not end work. The same module folds
retained canonical projection occurrences, not child IDs or launcher counts,
and separately names uncertainty. Existing
inspection/stop owners render expanded rows; warnings/batch actions remain
outside collapse. `hold-to-queue.ts` owns the Send gesture and `queue-discovery.ts`
owns its device-local learning hint. Keyboard submission uses fixed Steer with
Alt/Option+Enter for Queue. Attachment and configuration controls stay inline;
the existing picker and header options retain their own actions. Geometry
continues through the measured work dock/viewport and coordinated scroll owner.

## Personal worker dismissal batches

The Workers action sends one conditional group to the Hub's personal dismissal
resource. The store admits every exact target before its workspace lifecycle
lane, validates the group against one compact complete child evidence read, and
atomically saves the selected changes together. Trusted activity during a save
still retires affected marks; client observation fences keep active work visible.
Singleton dismiss/retire ordering and the version-1 private store remain unchanged.
The child reuses the adapter's owned current-history read and provider complete
coverage, not a cached browser projection. Transcript text and tool output never
enter the compact evidence response. Legacy incomplete sources retain a bounded
fallback and fail closed on exhaustion. See
[the dismissal protocol guide](../../api/guides/worker-dismissals.md) for bounds,
failure behavior and remaining provider-read costs, and
[dismissal read architecture](../worker-dismissal-read-architecture.md) for
storage ownership, evidence deadlines and browser-cache recovery.
