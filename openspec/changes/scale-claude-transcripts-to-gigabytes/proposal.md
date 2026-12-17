# Proposal

## Why

Claude Code transcripts reach gigabytes: long-running sessions with large
tool output grow without bound, and Claude Code only ever appends. The
transcript index from `fast-claude-history-loading` made paging and appends
cheap, but it keeps every normalized item in memory and rebuilds from byte 0
for several ordinary actions. Measured on transcripts built by concatenating
copies of a real session:

| Transcript | Cold read | Peak RSS |
| --- | --- | --- |
| 1 GB | 2.0 s | 850 MiB |
| 4 GB | 8.7 s | 2.5 GiB |

- The normalized items the index retains weigh about 27% of the file, so a
  4 GB transcript holds over 1 GB of heap for as long as it is open.
- Undo, redo and a model-attribution change rebuild the index from byte 0:
  a full cold read for each click.
- Five adapter reads ask for the whole timeline (`timeline: true`, in
  `src/chat/adapter.ts`), copying every item.
- Two provider paths read the whole file as one UTF-8 string: restart
  recovery of an interrupted revert commit, and the rebuilt crons read on
  every resume. Bun limits a string to 2^31−1 characters and a Buffer to
  4 GiB, so above about 2 GiB these reads throw, and the error was swallowed:
  the session silently lost its rebuilt crons, or recovery decided nothing
  was accepted. Below that they stall for seconds.

## What Changes

The change is delivered in five phases; this proposal covers all of them, and
phase 1 lands first.

1. **No whole-file transcript reads.** The resumed session's crons come from
   the conversation's transcript index; interrupted-commit recovery uses a
   bounded streaming scan that stops at its answer. A read failure other than
   a missing file is logged. An opt-in benchmark generates an N-GB transcript
   and reports cold read time, peak RSS, heap after GC, the longest
   event-loop stall and the bytes each path reads.
2. **Undo, redo and attribution without rebuilds.** Model attribution is
   resolved when a page is built; the staged revert boundary becomes a view
   over the index (turn positions and version chains), not a rebuild key.
3. **A normalized item log.** A worker pass writes normalized items to an
   on-disk log; the main thread keeps compact tables (offsets, positions,
   fingerprints, launcher/priced/turn indexes, under 50 MB at 4 GB) and pages
   read from the log through a byte-bounded LRU.
4. **A persistent cache and newest-first open.** Parsed transcript content
   is cached on disk under `$XDG_STATE_HOME/uatu`, size-capped, and validated
   against the transcript. Without a cache, the first open shows the newest
   part first and offers Load older once a background pass finishes.
5. **Named adapter facts.** The five whole-timeline adapter reads are
   replaced by named facts the index answers directly.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `claude-code-chat`: Claude transcripts of several gigabytes stay readable
  within a memory ceiling, open newest first, and undo/redo without
  rereading them.

## Impact

- Product code: `src/chat/claude/` (transcript, transcript index, provider,
  normalization; later a worker and a cache module), `src/chat/adapter.ts`
  (phase 5), `src/chat/performance.ts` (work counters).
- Disk: phase 4 writes a cache under `$XDG_STATE_HOME/uatu` (mode 0700),
  bounded by an LRU size cap.
- Memory: per workspace session, huge Claude transcripts stay under 512 MiB
  (phase 3).
- Scripts: `scripts/bench-claude-transcript.ts` (`bun run
  bench:claude-transcript`), never part of `bun test`.
- Supersedes design D7 (memory bound) of `fast-claude-history-loading`; that
  change should be archived before this one, as a follow-up.
- No new dependencies.
