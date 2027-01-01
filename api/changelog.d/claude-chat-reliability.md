## Hub 16 / Workspace 42 (Claude usage reports and question previews)

Compatibility: breaking (workspace)

### Changes

- `context_report` can carry `plan`, `session` or `planFailure` without an occupancy measurement (`total`). `accountsRevision` optionally identifies the account revision. A failed plan refresh reports `timeout` or `unavailable` instead of a plan, independently of session totals.
- The schema now includes existing session costs, durations, line counts and per-model totals, and the login's subscription, additional windows and extra usage. Plan objects allow future top-level fields.
- Question options can include `preview` text. Claude reports lost writes, denied permissions and refusals without fallback as warning notices.

### Migration

Regenerate workspace validators for revision 42. Revision 41 requires `total` and rejects new fields on closed objects. Bundled-web revision 9 refreshes cached clients. Hub revision remains 16.

When `total` is absent, leave occupancy unchanged. On `planFailure`, retain the last successful plan and its timestamp, indicate the failed refresh and still apply any session totals. A new `plan`, including `{}`, clears the failure. Ignore unknown plan fields. Display previews as text and continue answering with option labels.
