## Hub 15 / Workspace 40 (OpenCode list-price estimates)

Compatibility: breaking (workspace)

### Changes

- `TokenUsage` gains optional `costEstimated` (boolean, present only as `true`). It marks a `costUsd` that is, or includes, a list-price estimate rather than a cost the agent reported. On a sum (a task row's usage, a subagent line) it means some part is an estimate.
- An OpenCode 2.x `openai` message that OpenCode reports at zero, that has tokens, and whose model has an exact entry in OpenCode's catalog now carries the workspace's figure at the catalog's list prices in `costUsd`, with `costEstimated: true` (models a ChatGPT subscription covers are the usual case). A message OpenCode prices itself keeps OpenCode's figure and no marker.
- `WorkerSessionReport` gains optional `costEstimated`, set when the session cost includes such steps. Its `costUsd` is now `null` while the session's OpenCode total is zero and no step has ended yet.
- The Hub API and stored data are unchanged.

### Migration

Regenerate strict workspace validators for revision 40: revision 39's closed `TokenUsage` and `WorkerSessionReport` reject `costEstimated`. Present a figure with `costEstimated` as an estimate (for example `≈ $0.0036`, with an accessible "list-price estimate" label), never as money spent, and treat any total that includes one as an estimate too. No stored-data migration is required. Hub revision remains 15. Bundled-web revision 7 refreshes cached web assets whose validators would reject the new field.
