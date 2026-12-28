# Design

## Context

`TranscriptIndex` (`src/chat/claude/transcript-index.ts`, from
`fast-claude-history-loading`) reads a transcript incrementally in 8 MiB
chunks and keeps, per conversation, the whole normalized timeline
(`TranscriptNormalizer.items`), per-item fingerprints, accounting, turns and
the cron fold. `TranscriptIndexes` bounds retention by consumed source bytes
(128 MiB or 256 indexes, design D7 there), but always keeps the index being
read, so one huge transcript is retained whole however large it is.

### Measurements

A design study built 1 GB and 4 GB transcripts by concatenating copies of a
real session and rewriting UUIDs and `toolu_`/`msg_`/`req_` ids per copy:

| | 1 GB | 4 GB |
| --- | --- | --- |
| Cold index read | 2.0 s | 8.7 s |
| Peak RSS | 850 MiB | 2.5 GiB |
| Normalized items retained | ≈27% of file | ≈27% of file |

The committed benchmark (`bun run bench:claude-transcript`) reproduces this
on a synthetic seed, which is more text-heavy than the real session (prose
is retained in full). At 1 GiB on the development machine after phase 1:
cold read 3.3 s, peak RSS 2.9 GiB, heap after GC 1.1 GiB, longest event-loop
stall 31 ms (chunked async reads keep the loop responsive; the cost is
memory and total time), an older page 1 ms and 0 bytes, a resume's crons
0 bytes from the warm index, and a full recovery scan 1.4 s with no string
larger than one line.

Other costs found:

- `undo`, `redo` and `restore` move the staged boundary, and the boundary and
  the attribution key are part of the index's source identity: each such
  change rebuilds from byte 0.
- `src/chat/adapter.ts` asks for `timeline: true` in five places (worker
  evidence, covered replacement recovery, subagent accounting
  reconstruction, title repair, background-task reconciliation), each copying
  every item.
- Two provider reads used `readSessionTranscript`, which decoded the whole
  file into one string.

### Constraints

- Bun: a `Buffer` holds at most 4 GiB and a string at most 2^31−1 UTF-16
  code units. Nothing may build a whole-transcript string or buffer.
- Claude Code only appends. Uatu's own rewinds use the staged boundary or a
  new fork file.
- Agreed product decisions:
  1. A first open with no cache shows the newest part first: a provisional
     newest page without an older cursor. Load older appears once a
     background pass (about 2 s/GB) finishes, and the page then refreshes.
  2. A size-capped on-disk cache of parsed transcript content under
     `$XDG_STATE_HOME/uatu` (mode 0700, LRU cap) is acceptable. It is
     validated by device, inode, consumed offset, head and tail bytes, and a
     schema version.
  3. The memory ceiling per workspace session for huge Claude transcripts is
     512 MiB.
- Two branches in flight touch the same area and merge first or alongside:
  `fix/claude-transcript-cpu` (incremental title scan, one-file
  `getSession`, keeping the viewed transcript retained) and
  `perf/claude-transcript-worker` (a Bun Worker for line parsing). Phase 1
  is independent of both; phase 3 builds on the worker.

## Goals / Non-Goals

Goals: a transcript of several gigabytes opens, pages, undoes and redoes
within 512 MiB per workspace session; no read builds a whole-file string;
undo, redo and attribution changes do no transcript I/O; reopening a large
transcript after a restart costs little.

Non-goals: OpenCode and Antigravity history; the session catalog scan
(covered by `fix/claude-transcript-cpu`); rendering cost in the browser.

## Decisions

### D1. Phase 1: no whole-file transcript reads

`readSessionTranscript` decoded the whole file as one string. Its two
product callers change:

- `primeRevivedCrons` (every resume) reads `crons(now)` from the
  conversation's transcript index via `readTranscript(session.id)`. The
  conversation was just opened, so the index is normally caught up and the
  read does no I/O; otherwise it catches up incrementally. The cron fold
  already covers the whole file regardless of the staged boundary and
  ignores sidechain entries, so the answer is unchanged. Exception until
  phase 2: the index's source identity includes the model attribution key,
  so any attribution change (a different model than the stored one, or a
  model catalog that arrived after the index was warmed) rebuilds the index
  once from byte 0 (still streamed, never whole-file). This is a phase-1
  exception, not the end state: the spec requires no reread on an
  attribution change, which phase 2 delivers; the benchmark measures both
  resumes.
- Interrupted-commit recovery in `restoreDurableState` asks whether the
  fork holds more mainline reversible turns than the boundary. The fork is
  not the conversation's indexed file (the index is keyed by conversation
  and its source names the routed file), so it uses `scanTranscript`
  (`transcript.ts`): one pass in 8 MiB chunks, lines decoded one at a time,
  bounded to the size statted at open, stopping as soon as a turn past the
  boundary is seen. The work counter `claude-one-pass-bytes` records what it
  read.

`readSessionTranscript` moved out of `src/` to `tests/claude-transcript.ts`
(built on `scanTranscript`) for its test and fixture callers, so nothing in
`src/chat/claude/` reads a transcript as one string.

Both paths used to swallow every error (as did the session start's existence check). A missing file still means an empty
transcript; any other failure is now logged (`console.warn`, code only,
never content) and handled as before (no crons rebuilt; commit not
accepted).

Alternative: index the fork too. That would add a second index per
conversation for a one-off question answered after reading the first few
turns past the boundary.

### D2. Phase 2: attribution at page build, the boundary as a view

Model attribution is resolved when a page is built: items store the raw
model id and a page maps it through `attributeModel`, so the attribution key
leaves the index's source identity. The staged boundary likewise leaves the
identity: the index normalizes the whole file once and records, per
reversible turn, the timeline length and item versions at that turn. Where
an item is updated in place after the boundary (a tool result completing an
earlier tool row), the index keeps a version chain so a view ending at the
boundary returns the item as it was then. Undo, redo and restore then select
a view; they read no bytes and normalize nothing.

### D3. Phase 3: a normalized item log and compact tables

A worker pass (building on `perf/claude-transcript-worker`) parses and
normalizes lines and appends each normalized item version to a log file next
to the cache (D4). The main thread keeps only compact tables: per position,
the log offset and length of the current version; the prefix fingerprints;
launcher, priced-carrier and turn positions; accounting keys; the cron fold.
At 4 GB these stay under 50 MB. Pages read their items from the log through
a byte-bounded LRU of decoded items. `TranscriptIndexes` then weighs indexes
by heap held (tables plus LRU), replacing D7's source-byte weight, and the
per-session ceiling is 512 MiB.

### D4. Phase 4: persistent cache and newest-first open

The log and tables are persisted under `$XDG_STATE_HOME/uatu` (falling back
to `~/.local/state/uatu`), directory mode 0700, keyed by a hash of the
transcript path, with an LRU cap on total size. An entry is used only when
the transcript's device, inode, the cached consumed offset, the head bytes
and the bytes before the offset match, and the schema version is current;
otherwise it is discarded and rebuilt. A valid entry is extended by reading
only the appended bytes.

With no valid entry, the first open reads backwards from the end to the
newest complete turn boundary and returns a provisional newest page without
an older cursor, while the background pass builds the log. When it
finishes, the client is told to refresh, and Load older appears.

### D5. Phase 5: named adapter facts

The five `timeline: true` adapter reads are replaced by named facts the
index answers from its tables (worker evidence by id, replacement coverage,
subagent accounting, the title source, background tasks). The timeline
option remains for providers that have no index.

### D6. Supersedes D7 of `fast-claude-history-loading`

D7 there bounds retention by consumed source bytes and keeps the index being
read regardless of size. Phase 3 replaces that with a heap-weighted bound
and the 512 MiB ceiling. Archive `fast-claude-history-loading` before this
change (a follow-up, not part of this change).

## Test Strategy

- Phase 1: a spy on `fs.promises.readFile` proves no `.jsonl` file is read
  whole on resume or recovery; work counters prove a resume reads no
  transcript bytes from a warm index and a recovery scan stops before the end
  of a file larger than one chunk; `scanTranscript` yields exactly what
  `readSessionTranscript` yielded at chunk sizes from 1 byte up, across
  multibyte text, CRLF, blank lines and a last line without newline; a read
  failure other than ENOENT logs a warning on both paths.
- Phase 2: `rebuilds` and `entriesNormalized` stay 0 across undo, redo,
  restore and attribution changes; pages before and after equal the old
  rebuild's pages.
- Phase 3: log bytes read per page are bounded by the page's items; log
  pages equal `TranscriptNormalizer` output at every turn boundary of the
  fixtures (equivalence); the LRU stays within its byte cap.
- Phase 4: cache invalidation on replaced file (inode), truncation, rewrite
  of head or tail bytes, schema version bump, and corrupt entries; appends
  extend a valid entry; the cache directory is 0700 and the cap evicts least
  recently used entries; newest-first open shows the newest turn and no older
  cursor until the background pass finishes.
- Opt-in: a heap-under-cap check on a generated 1 GB file
  (`bun run bench:claude-transcript`, then asserting the session process's peak RSS under the
  512 MiB ceiling once phase 3 lands; heap alone misses off-heap buffers and
  pre-GC peaks). Never part of the default unit run.
- Tests never write into `openspec/`.

## Risks / Trade-offs

- Phase 1 reads resume crons through the index. If the live session's
  attribution key differs from the one the conversation was opened with,
  the index rebuilds once. That read streams, but the rebuilt index stays
  cached after priming the crons, so it retains the conversation's entries
  where the old whole-file read released them; phase 2 removes the key.
- In phase 1, resuming a conversation that has no index yet (never opened in
  this session) or whose model attribution changed builds the whole normalized
  index, so a multi-GiB conversation resumed cold can use several GiB of
  memory (phase-1 figures: about 2.9 GiB peak RSS at 1 GiB). Phases 2-3 bound it.
- The recovery scan stops at chunk granularity: it reads at least one
  8 MiB chunk (or the file).
- The cache (phase 4) holds transcript content on disk outside Claude's
  directory; it is user-private (0700) and bounded, but it is a second copy.
- Newest-first open shows a provisional page whose rows can change once the
  background pass knows earlier context (for example a tool row completed by
  a later result), which the client refresh absorbs.

## Migration Plan

None for phase 1. Phase 4's cache is versioned; an unknown version is
discarded.
