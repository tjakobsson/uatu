## Hub 16 / Workspace 42 (Switch agents within a conversation)

Compatibility: breaking (workspace)

### Changes

- `ConversationSummary.agent` identifies the active agent. The public ID stays unchanged. Optional `switchRevision` counts accepted switches, including returns to a previous agent.
- Timeline items can carry `segment` and `sourceAgent`. A notice with code `agent-switch` marks the start of a new segment.
- On a return visit, `workerSegment` on tool and background task rows identifies the first visit to that native session for dismissal identity.

### Migration

Regenerate closed workspace validators for revision 42. Keep the original ID as an opaque key. Read the active agent from the summary and refresh the snapshot and cursor on resync. Do not infer the destination from the ID or an earlier turn.

Bundled-web revision 9 updates the internal workspace client. Send `targetAgentId` on the switching prompt and the snapshot's `switchRevision` on all linked JSON mutations. Zero or omission denotes an unlinked conversation. On HTTP 409, show the error and refresh before a deliberate retry. Older binaries cannot safely route linked conversations. The Hub envelope and revision are unchanged.
