## Hub 15 / Workspace 38 (withheld worker outcomes)

Compatibility: breaking (workspace)

### Changes

- Closed `background_task` rows gain optional boolean `outcomeWithheld`. True means an inferred outcome was withheld after native observations changed during recovery. The row cannot authorize dismissal, including when its activity is Unavailable or Ended. It grants no result, ownership or Stop authority.
- Parent history does not retry or fail solely because that inferred outcome was withheld. Explicit parent reports and independently verified activity retain their own authority.
- The Hub API and saved-dismissal format are unchanged.

### Migration

Regenerate strict workspace validators for revision 38: revision 37's closed background row rejects `outcomeWithheld`. Preserve this marker on replacement rows and do not allow an Unavailable or Ended fallback to override a true value. Fresh authoritative terminal evidence can clear it; do not clear it merely because a sparse running update omits the field. Clients must continue to use authoritative Hub evidence and conditional revisions for dismissal saves. No stored-data migration is required. Hub revision remains 15 and bundled-web revision remains 4.
