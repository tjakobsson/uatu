## Hub 13 / Workspace 35 (Recent and ignored Files state)

Compatibility: breaking (Hub and workspace)

### Changes

- Personal workspace state accepts `recent` alongside `all` and `changed` for `filesFilter`. Partial updates retain unrelated preferences; an open client's view remains local.
- Personal state accepts boolean `showIgnored`. Permitted Gitignored files remain in the shared inventory, with independent `gitIgnoreStatus` and optional Uatu visibility exceptions. Snapshots and patches carry the client's ignored-visibility context; snapshots supply the legacy initial default independently of the saved preference.

### Migration

Hub revision 13 consumers must regenerate strict personal-state readers for the `filesFilter` value `recent` and the closed-object `showIgnored` field. Existing All/Changed records retain their meaning and an absent Files view defaults to All. Partial updates retain unrelated preferences.

Workspace revision 35 consumers must regenerate document and live-topic readers for `gitIgnoreStatus`, optional `ignoreVisibilityException`, and the `showIgnored` and `initialShowIgnored` snapshot/patch fields. Preserve these fields through document updates and keep ignored classification separate from exposure policy. Unknown classification stays visible without an ignored/clean assertion.

Files presentation does not override explicit preview URLs. Saved ignored visibility wins; otherwise --no-gitignore shows, otherwise any watched root explicitly requesting respectGitignore=true initially hides, otherwise ignored files show. This aggregation is root-order independent and never rejects conflicting legacy defaults. Git-ignore rules are browsing visibility, not an exposure boundary: use explicit Uatu excludes to prevent delivery.
