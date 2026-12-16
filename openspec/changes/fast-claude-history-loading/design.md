# Design

## Context

`ClaudeProvider.listMessages` served every page by reading the whole
transcript JSONL file, parsing every line, filtering sidechains, slicing at a
staged revert boundary and normalizing everything, then paging the result
locally. `HistoryReuse` cached the normalized result keyed by a hash of the
file's stat, but only below 32 MB (sized with `JSON.stringify`) and for 8
conversations, and every provider event invalidated it. `reversibleContext`,
`listPausedWakeups` and the adapter's subscribe path each read and parsed the
file again. After a read the provider restatted the file and retried while it
changed, giving up after 30 s.

Normalization itself was quadratic: `normalizeTranscriptEntries` located the
item to upsert with `items.findIndex`.

The seam to the adapter (`ProviderHistoryPage`) carried `completeItems`, the
whole visible normalized history, on every page. The adapter mined it for
subagent launcher rows, priced usage carriers, steer reconciliation, worker
evidence and recovery.

Cursors were `{version, end}` where `version` hashed the complete content, so
every append invalidated every outstanding cursor.

## Goals / Non-Goals

Goals: opening and paging a long Claude conversation costs work proportional
to what changed since the last read; reads succeed while the agent writes;
older-page cursors survive appends for every agent; the seam names what the
adapter needs.

Non-goals: subagent attribution fan-out on first paint, session catalog
scans, readiness probes, tool-output size, and OpenCode's whole-history
reads. They are left as they are; the index makes some of them easier later.

## Decisions

### D1. A transcript index owns each transcript file

`src/chat/claude/transcript-index.ts` exports `TranscriptIndex` (one file)
and `TranscriptIndexes` (the provider's bounded set, keyed by conversation id).
An index remembers the byte offset it has consumed, any incomplete trailing
line it already read (`pending`), the file's device, inode, size, `mtimeNs`
and `ctimeNs`, its first 64 bytes (`head`), and the 64 bytes before the offset
(`tail`). A catch-up opens the file, stats the handle, and:

- returns immediately without reading if the source, identity, size, and times
  all match;
- rebuilds from byte 0 when the source path, sidechain mode, parent id, staged
  revert boundary, or model-attribution key changed, when the identity changed,
  when the file shrank or stayed the same size with new times (an in-place
  rewrite), or when the remembered `head`, `tail`, or bounded `pending` edge
  samples (O(1) I/O, counted in `bytesRead`) no longer match;
- otherwise reads only `[offset + pending.length, size)` in 8 MiB chunks,
  consumes complete lines, and keeps an incomplete trailing line in `pending`
  so it is read once and processed once its newline arrives. A final segment
  without a newline is consumed immediately only when it parses as a whole
  JSON object (the old reader parsed such a line too).

Each consumed line is validated with the same rules as `readSessionTranscript`
(now `parseTranscriptLine`). Mainline entries feed reversible-turn detection,
session first/last entry timestamps (used by `getSession` for finished
subagents), and the cron fold; entries before the staged boundary feed the
normalizer.

Alternatives: caching whole parsed results (the old design) cannot be bounded
without losing exactly the large sessions; watching the file with an observer
adds lifecycle without saving work, since every read already stats once.

### D2. Incremental normalization with an id-indexed store

`TranscriptNormalizer` (normalization.ts) keeps the event memory across calls
and upserts through a `Map<id, position>`. `normalizeTranscriptEntries` is
now a one-shot use of it, so every stored-history caller loses the O(n²).
Upserts keep an item's first position, which is what makes positions stable
under appends: an append can replace an earlier item in place (a tool result
completing its tool row) or add items at the end, never insert in between.

The index maintains, incrementally, the subagent launcher ids and priced
carrier ids, accounting grouped by message id, reversible turns with their
mainline entry index, and the cron fold (`TranscriptCronFold`, which
`transcriptCrons` now uses).

### D3. History positions instead of content-versioned cursors

`src/chat/history-position.ts` defines `TimelinePositions`: a fingerprint per
prefix of the ordered entry ids (two 32-bit FNV-1a variants folded into a
53-bit number). A cursor is `{end, hash}`; it resolves when `end` is within
the current timeline and the prefix fingerprint at `end` matches. Appends
and in-place updates leave every prefix unchanged, so cursors survive them.
A rebuild that reproduces the same prefix (for example a model-attribution
change) also keeps cursors. A rewrite that changes an earlier identity, or a
timeline that became shorter than `end`, fails with `HistoryChangedError`
(409), as before.

The Claude index keeps its fingerprints incrementally (one number per item).
The Antigravity provider computes fingerprints over its timeline item ids on
each read. The OpenCode providers page over messages and compute fingerprints
over each message's identity together with the row identities it produces on
each read, which is linear in work they already do. Adding, removing, or
replacing a row inside an earlier message invalidates cursors past it, while
content edits to the same rows keep cursors valid; the page returns the
current content, which the client merges by id.

Tradeoff: a cursor no longer proves the content before it is unchanged, only
its identities and order. That is the property paging needs: an older page
continues exactly where the newer one stopped.

### D4. Named facts and an explicit timeline on the seam

`ProviderHistoryPage.completeItems` is replaced by:

- `facts: { launchers, pricedCarriers, backgroundTasks?, item(id) }` —
  conversation-wide rows the first page carries out of page for cost,
  attribution, and off-page worker guard projection, the launcher order
  attribution needs on every page, and an id lookup for any visible row;
- `timeline` — the complete visible timeline, returned only when the read asks
  for it with `listMessages(id, { timeline: true })`.

Every provider (Claude, OpenCode v1, OpenCode v2, and Antigravity) returns
`timeline` only on request. The adapter asks for the timeline on the reads
that must walk the whole conversation: worker-evidence reads, covered
replacement recovery, subagent accounting reconstruction, title repair,
background-task reconciliation, and covered OpenCode 2.x reads while a revert
may change which rows are visible. Ordinary page reads, steer reconciliation,
and steer withdrawal use `facts` (including `facts.item(id)` through
`inHistory(page)`).

Alternative considered: a separate provider method for complete reads. It
would duplicate the page evidence that V2 attaches (worker origins, revert
visibility, ownership guards), which must come from the same read.

### D5. No stability loop

A catch-up reads up to the size it statted. Bytes appended meanwhile are
read by the next catch-up. A page therefore reflects a consistent prefix of
the file, which is all the old loop guaranteed, without retrying.

### D6. Shared catch-up

Callers arriving while a catch-up runs wait for it and then run one more
(shared) catch-up, so a caller never receives a state older than its call
while concurrent callers still share work.

### D7. Memory bound

A retained index holds the normalized items of the consumed transcript plus
any pending trailing line (`offset + pending.length`).
`TranscriptIndexes` weighs each index by those retained transcript bytes and
evicts least recently used indexes beyond 128 MiB of consumed bytes or 256
indexes. The index just read and any related parent index it was read for are
both exempt from eviction, so a transcript larger than the budget stays
readable without rebuilding on every page and retains the subagent currently
being read beside it. A subagent transcript is read on behalf of its parent:
reading it marks the parent as used too, so attribution's many child reads
cannot evict the session being viewed. The count limit leaves room for those
child indexes, which are small and numerous. A disposed provider drops every
index.

Tradeoff: the bound counts source bytes, not heap. The normalized form is
smaller than the source for tool-heavy transcripts and larger for text-heavy
ones; the bound is a retention policy, not a heap guarantee. The measured
heap is recorded in the tasks.

### D8. Client range refresh during a running session

`readLoadedConversationRange` (`src/chat/ui.ts`) refreshes the reader's loaded
range across a fresh head and its older pages. Previously, a first traversal
warmed the range and a second verified that the stream cursor stayed put; any
stream advance during verification failed the refresh and left it to backoff
retry, and any append also turned older-page cursors into 409s.

With append-stable cursors the 409s are gone. The client now reads the loaded
range once, adopts the head read's stream position as the range's cursor, and
records per-row read positions (`RowReads`) for every item returned by the
head and older pages. It then catches up the assembled range (`catchUpLoadedRange`
and `ChatEventLog` in `src/chat/projection.ts`, bounded at 1,024 events and
1 MiB estimated bytes per conversation across at most 4 conversations, always
keeping the newest event) by
replaying the live events
the page's stream delivered after the head's position up to the current view
position and newest read, skipping row events whose sequence is already
covered by that row's read position so deltas never double-apply and the view
never visibly jumps backward to an older state. A read without a change fence
(every agent but OpenCode 2.x) answers at the cursor it captured before its
provider read, so its rows may already hold events published while it read;
such a snapshot also carries `readThrough`, the position at which the read
finished. Catch-up refuses a text delta between a row's read position and its
`readThrough`, since appending it could duplicate text the row already holds,
and the refresh reads once more. If the stream was lost while
the view is no further than the head read, no read finished past its own
position, and the server's replay ring still
retains the head's cursor (`headSequence >= replayFloor`, where snapshots
carry `replayFloor` whenever the replay ring has evicted earlier events), the
range installs at the head's position carrying its per-row read positions so
the reconnecting server replay does the same. Whichever cursor the range
settles at, the head's or one caught up past it, must still reach
`replayFloor`. If older-page reads (for example a cold adapter warming over
256 KiB), or a legacy provider publishing during the head read itself,
evicted it from the server's replay ring, the client retries once now that
the adapter is warm rather than subscribing from an expired cursor; if
neither can cover the
difference, the refresh installs nothing and leaves the existing view in place
for backoff retry. Recovery coalesces a request that arrives while it runs;
when that request is a `resync`, its current read installs nothing and
recovery reads again after its backoff. Another refresh that installs ends
recovery only if it started after the latest resync. The log cannot replay a
resync, and a visual's resync shares its terminal event's sequence, so
sequence coverage alone would install the head's pending visual metadata.
During undo, redo, revert or restore the composer takes resyncs instead of
recovery and reads once after the rewrite. That refresh answers any resync
before it and, once it installs, the rewrite's own resync during it. Each
resync is placed against the newest position the page received for that
conversation and generation (the applied view, or a received event an open
sequence gap holds back), not the applied view alone. Any other resync, such
as a finished visual's (at or behind that position, or without a position to
compare) during the refresh, goes to recovery when the operation ends, as if
it had arrived then, unless the conversation is no longer selected or a
reconnect error after a failed refresh already asks for a retry. Recovery
starts no read while a history operation is busy, so it never aborts that
operation's refresh; the operation's end wakes only a recovery waiting for it,
never one in its backoff.

## Risks / Trade-offs

- Residual blind spot for in-place rewrites: a rewrite that preserves device,
  inode, first 64 bytes, last 64 bytes before the offset, and any pending
  partial line — and either leaves `mtimeNs`/`ctimeNs` unchanged at the same
  size or grows the file — would go unnoticed until a detectable change.
  Claude Code only appends; uatu's own rewinds use the staged boundary or a
  new file.
- Retained indexes trade memory for reopen speed (D7).
- Cursors issued before the upgrade fail once with 409 and the client
  refreshes.

## Migration Plan

None. The cursor format is internal and the client already recovers from 409.
