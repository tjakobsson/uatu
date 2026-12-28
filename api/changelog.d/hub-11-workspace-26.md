## Hub 11 / Workspace 26

Compatibility: breaking (workspace)

### Changes

- Background task payloads can carry `stateUncertain`: retain known content but do not treat it as current execution evidence or authorize a worker stop. The schema also includes the existing child-inspection, usage, and foreground-task fields.
- `resultId` identifies one provider notification across pending, delivered and recovered forms. `toolUseIds` links multiple launcher calls to one worker occurrence; keep their individual task/cost rows without counting each alias as another worker.
- The internal session-child mutation `POST …/conversations/:id/background {requestId}` requests native parent-wide backgrounding of all eligible blockers, including shells; known acceptance is `{accepted:true}`, not a count. Capability `background-blocking-work` gates the operation.
- Background and V2 worker-stop operations retain ambiguous dispatched outcomes as `operation_outcome_unknown`/409. Accepted and unknown receipts are in memory only, retained up to 15 minutes after settlement, subject to earlier count/byte eviction. Adapter recreation or process restart loses them. An old request ID beyond retention can dispatch anew; clients must not automatically replay unknown operations on reconnect or reload.

### Migration

Strict workspace consumers must regenerate against revision 26, preserve uncertainty explicitly, and recover state read-only after an unknown operation. Internal child routes remain excluded from the public Hub API. Hub revision stays 11.
