# Tasks

## 1. No whole-file transcript reads (phase 1)

- [x] 1.1 Add `scanTranscript` (bounded chunks, size statted at open, early stop, `claude-one-pass-bytes` counter); rebuild the full-file `readSessionTranscript` test helper (`tests/claude-transcript.ts`) on it
- [x] 1.2 `primeRevivedCrons` reads crons from the conversation's transcript index
- [x] 1.3 Interrupted-commit recovery counts the fork's reversible turns with `scanTranscript`, stopping past the boundary
- [x] 1.4 Log read failures other than ENOENT on both paths
- [x] 1.5 Tests: scan equals the whole-file read at chunk sizes from 1 byte; early stop; size bound; no `readFile` of a transcript on resume or recovery; resume reads 0 transcript bytes from a warm index; recovery outcomes (not accepted, accepted, sidechain only, unreadable)
- [x] 1.6 Opt-in benchmark `scripts/bench-claude-transcript.ts` (`bun run bench:claude-transcript`)
- [x] 1.7 Update ARCHITECTURE.md and CLAUDE.md

## 2. Undo, redo and attribution without rebuilds (phase 2)

- [ ] 2.1 Store raw model ids; resolve attribution when a page is built; drop the attribution key from the index's source identity, so resuming with a different model no longer rebuilds the index
- [ ] 2.2 Record timeline length and item versions per reversible turn; version chains for items updated after a boundary
- [ ] 2.3 Serve a staged boundary as a view; drop the boundary from the source identity
- [ ] 2.4 Modify the rebuild requirement of `fast-claude-history-loading` (`specs/claude-code-chat/spec.md`, "Mutations and uncertain freshness require authoritative reconciliation") so a moved boundary or an attribution change no longer rebuilds, keeping rebuilds for real file mutations (replace, truncate, delete, in-place rewrite)
- [ ] 2.5 Tests: `rebuilds` and `entriesNormalized` stay 0 across undo, redo, restore and attribution changes; pages equal a full reread's

## 3. Normalized item log (phase 3)

- [ ] 3.1 Worker pass writes normalized item versions to a log (after `perf/claude-transcript-worker` merges)
- [ ] 3.2 Main-thread compact tables; pages through a byte-bounded LRU
- [ ] 3.3 `TranscriptIndexes` weighs indexes by heap held; 512 MiB per session (replaces D7 of `fast-claude-history-loading`)
- [ ] 3.4 Tests: log bytes per page bounded; log pages equal `TranscriptNormalizer` at every turn boundary; LRU cap; opt-in check on a generated 1 GB file that measures the session process's peak RSS against the 512 MiB ceiling (heap alone misses off-heap buffers and pre-GC peaks)

## 4. Persistent cache and newest-first open (phase 4)

- [ ] 4.1 Cache under `$XDG_STATE_HOME/uatu` (0700), LRU size cap, validation by dev/ino/offset/head and tail bytes/schema version
- [ ] 4.2 Tail-first provisional page without an older cursor; refresh and Load older when the background pass finishes
- [ ] 4.3 Tests: invalidation on replace, truncate, head/tail rewrite, version bump, corrupt entry; append extends; cap eviction; directory mode

## 5. Named adapter facts (phase 5)

- [ ] 5.1 Replace the five `timeline: true` adapter reads with named facts from the index
- [ ] 5.2 Tests: the adapter's Claude reads request no timeline

## 6. Follow-ups

- [ ] 6.1 Archive (or sync) `fast-claude-history-loading` before this change, so the main spec holds its rebuild requirement first; then archive this change with task 2.4's modification applied, so the main spec never holds both "boundary move or attribution change rebuilds" and "does not reread" (its D7 is superseded by D6 here). Do not sync or archive this change before phase 3 delivers the 512 MiB memory ceiling: until then the "Huge Claude transcripts stay within a memory ceiling" requirement is not true

## Evidence

Design study (copies of a real session, ids rewritten per copy):

| Transcript | Cold read | Peak RSS | Retained items |
| --- | --- | --- | --- |
| 1 GB | 2.0 s | 850 MiB | ≈27% of file |
| 4 GB | 8.7 s | 2.5 GiB | ≈27% of file |

Phase 1, measured on 2026-12-26 with a synthetic seed on a shared development
machine (Bun 1.5.0). Each run completed every step.

`bun run bench:claude-transcript -- --gb 1 --dir /var/tmp` (1.01 GiB written):

| Step | Time | Bytes read | Longest stall |
| --- | --- | --- | --- |
| Recovery scan (whole file, worst case) | 979 ms | 1,029 MiB | 7 ms |
| Cold read (index, newest page) | 3,329 ms | 1,029 MiB | 40 ms |
| Older page | 0 ms | 0 | 0 ms |
| Resume crons (warm index) | 0 ms | 0 | 0 ms |
| Resume crons, attribution changed (rebuild) | 3,259 ms | 1,029 MiB | 50 ms |

Process: peak RSS 2,621 MiB; after GC heap 1,089 MiB, RSS 1,691 MiB.

Past 2 GiB (the size whose whole-file reads used to throw), `--gb 3` (3.01 GiB written):

| Step | Time | Bytes read | Longest stall |
| --- | --- | --- | --- |
| Recovery scan (whole file, worst case) | 3,098 ms | 3,079 MiB | 9 ms |
| Cold read (index, newest page) | 11,039 ms | 3,079 MiB | 222 ms |
| Older page | 0 ms | 0 | 0 ms |
| Resume crons (warm index) | 0 ms | 0 | 0 ms |
| Resume crons, attribution changed (rebuild) | 10,100 ms | 3,079 MiB | 91 ms |

Process: peak RSS 6,987 MiB; after GC heap 3,263 MiB, RSS 4,323 MiB. Readable, but far over the 512 MiB ceiling that phases 2–3 deliver.

Small run, `--gb 0.02` (0.03 GiB written):

| Step | Time | Bytes read | Longest stall |
| --- | --- | --- | --- |
| Recovery scan (whole file, worst case) | 38 ms | 26.6 MiB | 9 ms |
| Cold read (index, newest page) | 88 ms | 26.6 MiB | 20 ms |
| Older page | 0 ms | 0 | 0 ms |
| Resume crons (warm index) | 0 ms | 0 | 0 ms |
| Resume crons, attribution changed (rebuild) | 69 ms | 26.6 MiB | 14 ms |

Process: peak RSS 179 MiB; after GC heap 31 MiB, RSS 118 MiB. The
attribution-change resume rereads the whole file (one extra index rebuild),
as D6 expects.
