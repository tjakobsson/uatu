## Hub 11 / Workspace 27

Compatibility: breaking (workspace)

### Changes

- Closed `QueuedMessage` payloads can carry `unconfirmed:true` when steer admission or paused-batch resume may have applied. Retain the input and attachments, suppress repeat/edit/remove/batch mutations, and recover state read-only. Inbox presence confirms admission, not a batch resume. Late acknowledgements may update visible state but never initiate a delayed background follow-up.
- Internal same-build steer action responses can carry `automaticBackground`: `not-needed`, `accepted`, `unavailable`, `failed` or `unknown`. Primary acceptance survives partial/unknown background outcomes; accepted means only native request acknowledgement, not delivery, affected counts or worker completion.
- Retained composite receipts are initiating-account scoped and snapshot the first policy. Accepted and primary/follow-up unknown results remain bounded by the existing 1,000-entry, 512 KiB, 15-minute in-memory receipt limits. Expiry, eviction, adapter recreation or process restart end receipt protection. Unknown handles are bounded by the existing pending dock; no durable journal or reconnect/reload mutation replay is introduced.
- Native steer/resume unknown receipts remain retained even without automatic-policy context. Missing private child trust does not merge authenticated accounts: a separate opaque internal operation key preserves deduplication without asserting a principal or enabling automation. The original client correlation ID is preserved; degraded Hub feedback snapshots have their own bounded first-decision lifetime. Queue → Steer / Send now browser transport loss and 5xx show persistent page-local unconfirmed guidance and read-only recovery.

### Migration

Strict workspace payload consumers must regenerate for revision 27 and preserve the unconfirmed marker explicitly. Do not treat an uncertain action as a failed draft to resubmit. Hub revision remains 11; personal preference endpoints are additive. Policy production and compact touch integration are implemented. The degraded-receipt correction changes no public body/response fields or policy authority.
