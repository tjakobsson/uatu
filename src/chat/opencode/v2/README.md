# OpenCode 2.x history

`native-history.ts` owns native transcript reads and their stream coverage.
`thread-page.ts` indexes an archived visit for display, handoff and `thread_read`.
Its index can be reused only with the same native message array and visibility
boundary. It stores positions, turn and prompt information, duplicate-row
locations and bounded worker projections, not a second copy of the conversation.
Child ownership is checked separately. Archive reads do not recover live
workers, backfill their launchers or infer outcomes from child transcripts.

OpenCode's `message.list` cursor continues a native page. It does not identify
the normalized rows before a Uatu position, the first prompt, or the execution
end after a reply. Cold reads therefore scan the native history. With stream
coverage and a retained index, an older page normalizes only its requested
messages. Disconnected reads, invalidated or oversized sources, and changes
to verified worker associations can require another full fold.
