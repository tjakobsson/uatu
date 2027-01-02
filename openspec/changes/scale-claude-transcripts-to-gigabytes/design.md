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
is retained in full). The figures after phase 1 are recorded once, under
Evidence in `tasks.md`. Parsing in the scan worker (#727) keeps the event loop
responsive; the cost that remains is memory and total time.

Other costs found:

- `undo`, `redo` and `restore` move the staged boundary, and the boundary and
  the attribution key are part of the index's source identity: each such
  change rebuilds from byte 0.
- The adapter (`src/chat/adapter.ts` and `src/chat/adapter/`) asks for
  `timeline: true` in several places (worker evidence, covered replacement recovery, subagent accounting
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
- Two merged changes touch the same area: #726 (incremental title scan,
  one-file `getSession`, keeping the viewed transcript retained) and #727 (a
  Bun Worker for line parsing). Phase 3 builds on the worker.

## Goals / Non-Goals

Goals: a transcript of several gigabytes opens, pages, undoes and redoes
within 512 MiB per workspace session; no read builds a whole-file string;
undo, redo and attribution changes do no transcript I/O; reopening a large
transcript after a restart costs little.

Non-goals: OpenCode and Antigravity history; the session catalog scan
(covered by #726); rendering cost in the browser.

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
  (`transcript-one-pass.ts`): one pass in 8 MiB chunks, lines decoded one at a time,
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
leaves the index's source identity. The live rule that lets a message inherit
the window variant (`[1m]`) an init message named does not apply to stored
messages: a transcript holds no init message, and inheriting before the ids
are resolved would hide what a message itself reported. The staged boundary likewise leaves the
identity: the index normalizes the whole file once and records, per
reversible turn, the timeline length and item versions at that turn. Where
an item is updated in place after the boundary (a tool result completing an
earlier tool row), the index keeps a version chain so a view ending at the
boundary returns the item as it was then. Undo, redo and restore then select
a view; they read no bytes and normalize nothing.

### D3. Phase 3: a row log and compact tables, normalized in the worker

The rows of a transcript are kept as an append-only log of encoded records
(`transcript-rows.ts`): each item version, each prompt that begins a
reversible turn and each message's accounting is one JSON record, in the
order the transcript produced them. A row written again is a new record, so
the version chains of D2 are record numbers.

**The log is memory first.** Its newest 16 MiB stay in memory. Past that, the
oldest blocks move to a file under `$XDG_STATE_HOME/uatu` (falling back to
`~/.local/state/uatu`), so all but the largest conversations never write one. The file holds transcript content: its
directory is 0700, it is created 0600 and unlinked as soon as it is open. No
other process finds it by name and it ends with the process. It closes when
nothing references its log any more, because a page's lookup of another row
can outlive the index's use of the log. When it cannot be written, the rows
stay in memory and one warning says so, without content. Up to 4 MiB of
decoded rows are kept for reads that repeat them.

**Normalization runs in the scan worker.** The first version normalized on
the main thread and only moved the rows to the log. The rows no longer cost
memory, but peak RSS was still 590–950 MiB on 1–3 GiB files: every parsed
entry was cloned to the main thread, and that garbage outgrew what the index
held. A full collection on the main thread stalls it for 170–350 ms, so
collecting there was not an option. The worker now keeps, per reading, what
parsing and normalizing carry from one append to the next
(`transcript-reader.ts`), and posts each batch as one transferred buffer of
encoded records plus the facts the tables need. It collects its own heap
after every 64 MiB read, where a stall delays nobody.

**The main thread holds the log and tables**: per position the current record,
its turn count, the prefix fingerprint and a hash of the id; launcher and
priced positions; turn marks; accounting records; the cron facts. A hash table
of numbers (`transcript-ids.ts`) finds a row by id, because a map of 400,000
id strings costs 56 MiB. Ids can share a hash, so each candidate row is read
and its id compared. The worker numbers ids the same way, from 64 bits of hash,
since it holds no rows to compare. Every number per row is in a typed array
(`number-column.ts`). Plain arrays and a map of the ids cost up to 280 bytes a
row in both threads: a 4 GiB file with 1.3 million rows peaked at 860 MiB, and
collecting that heap made its cold read twice as long. They now cost 75 to 100.

Views (`transcript-view.ts`) stay synchronous. The turn token that a turn's
replies share by identity is a number in the log and one object per number on
the main thread; the worker reports which numbers ended, also when a later
append ends a turn.
The prompts of the reversible turns are records in the log too. Undo, redo,
revert and restore look up the turns they need and never read every prompt.

Two things kept memory from being released, both found by measuring:

- A transferred buffer is freed as soon as its bytes are in the file or copied.
  Left to the collector, more than 100 MiB of them piled up.
- JavaScriptCore links each table a `Map` outgrew to its successors. One stale
  pointer to an old table then keeps every entry evicted since, and about one
  run in ten on a 3 GiB file peaked at 580–640 MiB for it. The worker replaces
  the normalizer's bounded maps with copies before each collection.

**One implementation, two hosts.** Without a worker the same reader runs on
the main thread. When the worker stops, the state it held is gone, so its
readings start over from byte 0 on the main thread, using the same open
descriptor when a scan was running. A scan that fails or is cancelled drops the
reading, and the worker's state is released when its index is rebuilt,
trimmed, forgotten or disposed.

Alternative: keep normalizing on the main thread with smaller batches, or run
the worker in `smol` mode. Neither lowered the peak enough.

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

An older page reads only the launchers of the subagent runs its rows name. The
newest page still carries every launcher to the client, so its size and cost
grow with their number: a 3 GiB file with 10,918 launchers (44 MB) spends about
155 ms on the main thread decoding them. Phase 5 replaces that too.

The `timeline: true` adapter reads are replaced by named facts the
index answers from its tables (worker evidence by id, replacement coverage,
subagent accounting, the title source, background tasks). The timeline
option remains for providers that have no index.

### D6. Supersedes D7 of `fast-claude-history-loading`

D7 there bounds retention by consumed source bytes and keeps the index being
read regardless of size. Phase 3 weighs an index by the memory it holds: its
log's blocks and decoded rows, an incomplete last line, the inputs of the up to
2,048 tool calls the normalizer remembers, the wakeup prompts, and 100 bytes a row for the tables
of both threads. The bounds stay 128 MiB and 256 indexes, and
the same indexes stay exempt (the one being read, the one in front, and their
parents), each now bounded by its log's 20 MiB, those inputs and its rows'
tables instead of by nothing. `fast-claude-history-loading` is archived, so the main spec holds
its requirements.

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
- Phase 3: log bytes read per page are bounded by the page's items; views
  equal a whole-file `TranscriptNormalizer` pass, also with the log on disk,
  without the worker, and with the worker stopped during a scan or between
  appends; hidden facts and turn-token identity survive the log; ids that share
  a hash are told apart; the file is private and unlinked, and a write failure
  keeps the rows in memory; decoded rows stay within their byte cap; dropped
  indexes release the worker's state.
- Phase 4: cache invalidation on replaced file (inode), truncation, rewrite
  of head or tail bytes, schema version bump, and corrupt entries; appends
  extend a valid entry; the cache directory is 0700 and the cap evicts least
  recently used entries; newest-first open shows the newest turn and no older
  cursor until the background pass finishes.
- Opt-in: a heap-under-cap check on a generated 1 GB file
  (`bun run bench:claude-transcript -- --max-rss 512`, which fails when the
  process's peak RSS exceeds the ceiling; heap alone misses off-heap buffers,
  the worker and pre-GC peaks). Never part of the default unit run.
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
  memory (peak RSS under Evidence in `tasks.md`). Phases 2-3 bound it.
- Phase 3 reads a large transcript cold more slowly: one thread parses,
  normalizes and encodes what two did in parallel (figures under Evidence in
  `tasks.md`). The main thread is idle meanwhile, and an append costs only its
  own lines.
- Without the worker, a large cold read runs on the main thread, in steps of
  one batch, and stalls it for up to about 50 ms at a time. It collects after
  every 64 MiB there too, which is quick because the thread no longer holds
  the rows.
- The ceiling covers any file size but not any row count: every row costs its
  table entries, about 100 bytes. It holds up to some 2.5 million rows, and the
  requirement promises 2 million. Real
  transcripts average 10.6 KB a row (the densest of 30 had 4.2 KB), so that is
  about 25 GB of one. A made-up 3 GiB file of two-word messages, 11 million rows,
  peaked at 1.3 GiB.
- The normalizer remembers the whole inputs of the last 2,048 tool calls, and the
  cron fold every scheduled wakeup, both in memory. The requirement assumes at
  most 64 MiB of them. In 1,303 real transcripts the inputs reached 2.7 MB and no
  wakeup was scheduled. A byte bound was tried and dropped: it lost the input
  of a call whose result repeats, which real transcripts do contain.
- The row log's file has no size cap: it took 0.8–4.1 GiB for the
  benchmark transcripts, up to about the transcript's own size. It lasts as long as its index. When it cannot be written, the
  rows stay in memory past the ceiling, an exception the requirement names: a
  conversation that costs more memory is better than one that does not open.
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
