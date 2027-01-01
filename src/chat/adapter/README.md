# src/chat/adapter/

The modules of the adapter coordinator, [`../adapter.ts`](../README.md).

## Modules

- `background-recovery.ts` — background tasks and wakeups, their recovery cycles and actions.
- `conversation-projection.ts` — one conversation's timeline, the projection store, worker-result provenance.
- `dock.ts` — the Dock: the Composer's pending steers and held messages, the submission decision.
- `errors.ts` — the errors the adapter throws to callers.
- `history-reader.ts` — Native history pages into the displayed conversation.
- `interactions.ts` — permission and question requests, notifications.
- `reversible-history.ts` — Undo, Redo, Revert, Restore.
- `switch.ts` — checks native and local evidence for idle top-level sessions in the prompt lane. The picker and router share its row checks via `../switch-blockers.ts`.
- `worker-accounting.ts` — subagent spend attributed to launcher rows.
