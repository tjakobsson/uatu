# src/chat/adapter/

The modules of the adapter coordinator, [`../adapter.ts`](../README.md).

## Modules

- `background-recovery.ts` — background tasks and wakeups, their recovery cycles and actions.
- `conversation-projection.ts` — one conversation's timeline, the projection store, worker-result provenance. For linked sessions, a changed recovery batch publishes one resync instead of assigning old rows to the current visit. The router supplies persisted membership even before the first page after restart.
- `dock.ts` — the Dock: the Composer's pending steers and held messages, the submission decision. Pending and unconfirmed input keeps the session reserved across workspace processes even after a turn stops.
- `errors.ts` — the errors the adapter throws to callers.
- `history-reader.ts` — Native history pages into the displayed conversation. Linked pages retain native order. Earlier pages pair an isolated archive read with live metadata, without replaying the active transcript. `beginVisit` retires the previous visit’s steer refusals at switch acceptance.
- `interactions.ts` — permission and question requests, notifications.
- `reversible-history.ts` — Undo, Redo, Revert, Restore. Visit guards check the complete visible native order, not the projection’s display timestamps.
- `switch.ts` — checks native and local evidence for idle top-level sessions in the prompt lane. The picker and router share its row checks via `../switch-blockers.ts`. Admission reads the indexed tail with live controls and configuration. It checks pending input, staged history and workers separately, including work outside the tail.
- `worker-accounting.ts` — subagent spend attributed to launcher rows.
