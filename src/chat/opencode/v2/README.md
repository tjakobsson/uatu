# OpenCode 2.x history

- `native-history.ts` owns native transcript reads and their stream coverage.
- `switch-history.ts` indexes worker evidence for switch admission. Warm checks revisit worker launches, reports and child execution boundaries, not unrelated conversation turns. They never cache an idle verdict.
- `thread-page.ts` indexes an archived visit for display, handoff and `thread_read`.

Live and archived pages use the same worker fold and prefix identities.
Verified child execution ends separate reused launches, and private response
evidence can disambiguate a parent's reports. Archive pages never include
child transcripts, backfill launchers or grant worker controls.

The index stores positions, turn and prompt information, duplicate-row locations
and bounded worker projections, not a second copy of the conversation. Reuse
requires the same parent array, visibility boundary, verified associations and
covered child reads. A changed or evicted child retires its dependent index.

OpenCode's `message.list` cursor continues a native page. It does not identify
the normalized rows before a Uatu position, the first prompt, or the execution
end after a reply. Cold reads therefore scan the native history. With stream
coverage and a retained index, an older page normalizes only its requested
messages. Disconnected reads, invalidated or oversized sources, and changes
to verified worker associations can require another full fold.
