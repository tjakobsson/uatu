# Proposal

## Why

When OpenCode moves a conversation to another worktree, the previous workspace can appear to be working even after its conversation list is empty (#594). A steer waiting for attachment lookup can also reach the agent after the conversation leaves (#747).

## What Changes

- Treat an observed OpenCode V2 move as a workspace membership change, not as the end of a turn.
- Withdraw only the departing conversation's local activity, pending requests and worker tracking. Do not stop or restart its work.
- Refresh the destination inventory and recover activity from workspace-confirmed provider evidence.
- Prevent a steer from going out if its conversation is removed during attachment lookup. Preserve the outcome of requests already dispatched without reviving old activity.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `opencode-chat`: define how a live move affects membership, activity and pending steer admission.

## Impact

OpenCode V2 normalization, the internal provider lifecycle, Chat adapter and Dock, their tests and documentation. No new public routes, runtime dependencies, automatic navigation, or changes to worker Stop authority.
