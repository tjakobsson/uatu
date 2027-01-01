## Hub 16 / Workspace 42 (Switch agents within a conversation)

Compatibility: breaking (workspace)

### Changes

- `ConversationSummary.agent` identifies the active agent. The public ID stays unchanged. Optional `switchRevision` counts accepted switches, including returns to a previous agent.
- `context_report.session` describes the reporting agent's cumulative session usage, including per-model totals. Optional `since` marks the start of coverage in Unix epoch milliseconds.
- Timeline items can carry `segment` and `sourceAgent`. A switch triggers a `conversation-rewritten` resync. The `agent-switch` notice marks the segment boundary in history, not in a live `item.upsert`.
- In workspace chat status, `agent-switch` identifies eligible sources. Live targets also need `uatu-tools`, known agent metadata and a usable login.
- Treat a fallback snapshot with `active-agent-unavailable` in the current segment as read-only for that actor. Preserve drafts and refresh before sending or switching.
- On a return visit, `workerSegment` on tool and background task rows identifies the first visit to that native session for dismissal identity.

### Migration

Regenerate closed workspace validators for revision 42. Keep the original ID as an opaque key. Read the active agent from the summary and refresh the snapshot and cursor on resync. Do not infer the destination from the ID or an earlier turn.

Keep full item IDs as opaque keys across pages and live events. Later visits qualify IDs, including on return to a previous agent. Detect usage carriers by `assistant_message`, empty `markdown` and `usage`, not by an ID prefix. Count each carrier once. For `steer-refused`, restore only a matching local draft from the same segment: compare the full ID with `notice:steer-refused:<requestId>` initially and `visit:<segment>:notice:steer-refused:<requestId>` after switching.

Bundled-web revision 9 updates the internal workspace client. Every prompt with `targetAgentId` requires `switchRevision`. Send **0** for the first switch, even when the summary omits it. Once linked, send the snapshot's revision on every JSON mutation. On HTTP 409, preserve the draft, show the error and refresh before a deliberate retry. Confirm a changed destination before sending. Older binaries cannot safely route linked conversations. The Hub envelope and revision are unchanged.
