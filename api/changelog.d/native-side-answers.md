## Hub 11 / Workspace 28 (native side answers)

Compatibility: additive from workspace revision 27; breaking (workspace) from revision 24

### Changes

- OpenCode V2 declares `side-generation`. Internal authenticated, origin-checked `POST /api/chat/conversations/:conversationId/aside` accepts only `{requestId, question}` (nonempty, at most 16,384 UTF-8 bytes) and returns only `{text}` with no-store. It uses native `session.generate`, not prompt/interrupt/background, and does not admit conversation history or run an agent tool loop. Missing capability returns 409; foreign conversations return 404. V1/Claude do not offer the command.
- `/btw` uses the isolated action and page-local answer presentation. A tool-call-only native result can be empty; no Uatu tool executor or automatic retry is introduced. Personal side answers are not cached in shared workspace receipts. The initiating page prevents concurrent duplicate clicks; a fresh explicit request performs fresh inference, without a durable exactly-once claim.
- An unconfirmed steer withdrawal returns 409 with the additive code `steer-withdrawal-unconfirmed`, not a missing-entry conflict. The existing `unconfirmed:true` pending marker also covers withdrawal: retain input and attachments and reconcile read-only; passive absence, including filtered/reverted history, does not confirm cancellation. A client with withdrawal-specific uncertainty may offer an explicit **Retry withdrawal**, cancelling only the original inbox ID without editing, conversion or resubmission. Admission/resume uncertainty remains read-only. No mutation is retried automatically, and per-entry in-flight locks prevent duplicate/conflicting clicks. Retry classification is page-local; the generic marker alone does not grant the exception after reload. No new payload fields or closed-enum values are introduced.

### Migration

Strict workspace payload consumers upgrading from revision 24 must regenerate against revision 28, including the revision 25–27 pending-input and worker changes below. Preserve `delivery`, `paused`, `unconfirmed`, worker-session identity, and worker uncertainty; accept the new queue change kinds and recover unknown mutations read-only rather than resubmitting them. The Hub revision remains 11. Same-build web clients use the new side-answer endpoint; it remains an excluded internal child route, not a public Hub operation. Existing personal background policy and strict pending-input contracts remain unchanged.
