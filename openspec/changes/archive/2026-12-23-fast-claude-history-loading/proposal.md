# Proposal

## Why

Opening a long Claude Code conversation is slow, and opening one that is
still running can fail outright. Synthetic transcripts reproduce both:

- Normalizing stored history upserts each item with a linear search, so a
  50,000-line transcript takes 14–24 s to normalize instead of about 0.1 s.
- Every history page, paused-wakeup listing and reversible-history check
  reads, parses and normalizes the whole transcript again. The provider's
  reuse cache retains only results under 32 MB and is invalidated by every
  live event, so the large sessions that need it never benefit.
- A page read restats the transcript and starts over if it changed, until a
  30 s deadline. A 20,000-line session that the agent appends to every
  250 ms never loads ("Claude transcript kept changing during the read").
- Older-page cursors are bound to a hash of the whole history, so any append
  turns Load older and the client's range refresh into a 409.

## What Changes

- Add a **transcript index** (`src/chat/claude/transcript-index.ts`): one
  module that owns a Claude Code transcript file, remembers how far it has
  read, parses and normalizes only appended complete lines, and derives
  history pages, reversible turns, paused crons and subagent launcher rows
  from the same pass. Truncation, replacement or rewrite of the file, a
  moved staged-revert boundary, or changed model attribution rebuild the
  index. Concurrent readers share one catch-up. Retained indexes are bounded.
- Remove the 30 s stability loop and the Claude provider's use of the
  whole-result `HistoryReuse` cache. OpenCode keeps `HistoryReuse`.
- Upsert normalized transcript items through an id-to-position map
  everywhere stored history is normalized.
- Make older-history cursors name a **history position**: the number of
  timeline entries before the page and a fingerprint of their identities.
  Appends keep cursors valid; only a rewrite of the earlier timeline yields
  "history changed" (HTTP 409). All four providers (Claude, OpenCode v1/v2,
  and Antigravity) use it.
- Replace `ProviderHistoryPage.completeItems` with named conversation-wide
  facts (`facts.launchers`, `facts.pricedCarriers`, `facts.backgroundTasks`,
  `facts.item(id)`) and a `timeline` every provider returns only on request,
  for the reads that genuinely walk the whole visible conversation.
- Redesign the client's loaded-range refresh: read the range once, then
  replay the events the page's stream delivered (or, with the stream lost,
  the server's replay) onto it, using per-row read positions so no event
  applies twice and the view never shows an older state.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `claude-code-chat`: Claude history is read incrementally through a
  transcript index instead of whole-transcript reuse.
- `chat-agents`: older-history cursors survive appends for every agent.

## Impact

- Product code: `src/chat/claude/` (new transcript index, provider,
  normalization, transcript reader), `src/chat/history-position.ts` (new),
  `src/chat/history-reuse.ts`, `src/chat/provider.ts`, `src/chat/adapter.ts`,
  both OpenCode providers, `src/chat/antigravity/provider.ts`,
  `src/chat/projection.ts`, `src/chat/replay.ts`, `src/chat/ui.ts`,
  `src/server/routes.ts` (import).
- Wire: the workspace Chat API is internal (excluded from the public
  contract in `api/exclusions.yaml`). `olderCursor` stays opaque; cursors
  issued before the upgrade are rejected with the existing 409, which the
  client already answers by refreshing.
- Memory: a retained index keeps the normalized items of its transcript.
  The bound is documented in the design.
- No new dependencies.
- Out of scope: subagent attribution fan-out on first paint, session
  catalog scans, readiness probes, tool-output size, and OpenCode's
  whole-history loading.
