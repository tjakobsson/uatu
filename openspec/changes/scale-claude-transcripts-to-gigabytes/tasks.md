# Tasks

## 1. No whole-file transcript reads (phase 1)

- [x] 1.1 Add `scanTranscript` (bounded chunks, size statted at open, early stop, `claude-one-pass-bytes` counter); rebuild the full-file `readSessionTranscript` test helper (`tests/claude-transcript.ts`) on it
- [x] 1.2 `primeRevivedCrons` reads crons from the conversation's transcript index
- [x] 1.3 Interrupted-commit recovery counts the fork's reversible turns with `scanTranscript`, stopping past the boundary
- [x] 1.4 Log read failures other than ENOENT on both paths
- [x] 1.5 Tests: scan equals the whole-file read at chunk sizes from 1 byte; early stop; size bound; no `readFile` of a transcript on resume or recovery; resume reads 0 transcript bytes from a warm index; recovery outcomes (not accepted, accepted, sidechain only, unreadable)
- [x] 1.6 Opt-in benchmark `scripts/bench-claude-transcript.ts` (`bun run bench:claude-transcript`)
- [x] 1.7 Update `docs/architecture/chat-surface.md` and CLAUDE.md

## 2. Undo, redo and attribution without rebuilds (phase 2)

- [x] 2.1 Store raw model ids; resolve attribution when a page is built; drop the attribution key from the index's source identity, so resuming with a different model no longer rebuilds the index
- [x] 2.2 Record timeline length and item versions per reversible turn; version chains for items updated after a boundary
- [x] 2.3 Serve a staged boundary as a view; drop the boundary from the source identity
- [x] 2.4 Modify the main spec's rebuild requirement with a MODIFIED delta (`openspec/specs/claude-code-chat/spec.md`, "Claude transcript paging reuses unchanged native history", scenario "Mutations and uncertain freshness require authoritative reconciliation") so a moved boundary or an attribution change no longer rebuilds, keeping rebuilds for real file mutations (replace, truncate, delete, in-place rewrite)
- [x] 2.5 Tests: `rebuilds` and `entriesNormalized` stay 0 across undo, redo, restore and attribution changes; pages equal a full reread's

## 3. Normalized item log (phase 3)

- [x] 3.1 The scan worker (#727) normalizes and encodes item versions, prompts and accounting; the main thread appends them to a row log whose newest bytes stay in memory
- [x] 3.2 Main-thread compact tables; pages through a byte-bounded cache of decoded rows
- [x] 3.3 `TranscriptIndexes` weighs indexes by memory held; 512 MiB per session (replaces D7 of `fast-claude-history-loading`)
- [x] 3.4 Tests: log bytes per page bounded; views equal `TranscriptNormalizer` with the log on disk, without the worker and after the worker stopped; decoded-row cap; opt-in `--max-rss` check on a generated file that measures the process's peak RSS against the 512 MiB ceiling (heap alone misses off-heap buffers, the worker and pre-GC peaks)

## 4. Persistent cache and newest-first open (phase 4)

- [ ] 4.1 Cache under `$XDG_STATE_HOME/uatu` (0700), LRU size cap, validation by dev/ino/offset/head and tail bytes/schema version
- [ ] 4.2 Tail-first provisional page without an older cursor; refresh and Load older when the background pass finishes
- [ ] 4.3 Tests: invalidation on replace, truncate, head/tail rewrite, version bump, corrupt entry; append extends; cap eviction; directory mode

## 5. Named adapter facts (phase 5)

- [ ] 5.1 Replace the `timeline: true` adapter reads with named facts from the index
- [ ] 5.2 Send launchers to the client compactly, so the newest page no longer grows with their number
- [ ] 5.3 Tests: the adapter's Claude reads request no timeline

## 6. Follow-ups

- [ ] 6.1 Archive this change with task 2.4's modification applied, so the main spec never holds both "boundary move or attribution change rebuilds" and "does not reread". Do not sync or archive this change before phase 3 delivers the 512 MiB memory ceiling: until then the "Huge Claude transcripts stay within a memory ceiling" requirement is not true

## Evidence

Design study (copies of a real session, ids rewritten per copy):

| Transcript | Cold read | Peak RSS | Retained items |
| --- | --- | --- | --- |
| 1 GB | 2.0 s | 850 MiB | ≈27% of file |
| 4 GB | 8.7 s | 2.5 GiB | ≈27% of file |

Phase 1, measured on 2026-12-28 with a synthetic seed on a shared development
machine (Bun 1.5.0), with the index parsing in the scan worker (#727). Each run
completed every step. Without the worker (2026-12-26), the 3 GiB cold read took
11,039 ms and peak RSS was 6,987 MiB: the worker is faster but peaks higher.

`bun run bench:claude-transcript -- --gb 1 --dir /var/tmp` (1.01 GiB written):

| Step | Time | Bytes read | Longest stall |
| --- | --- | --- | --- |
| Recovery scan (whole file, worst case) | 1,210 ms | 1,029 MiB | 25 ms |
| Cold read (index, newest page) | 2,400 ms | 1,029 MiB | 25 ms |
| Older page | 1 ms | 0 | 0 ms |
| Resume crons (warm index) | 0 ms | 0 | 0 ms |
| Resume crons, attribution changed (rebuild) | 2,271 ms | 1,029 MiB | 30 ms |

Process: peak RSS 3,050 MiB; after GC heap 1,083 MiB, RSS 1,658 MiB.

Past 2 GiB (the size whose whole-file reads used to throw), `--gb 3` (3.01 GiB written):

| Step | Time | Bytes read | Longest stall |
| --- | --- | --- | --- |
| Recovery scan (whole file, worst case) | 3,868 ms | 3,079 MiB | 21 ms |
| Cold read (index, newest page) | 7,002 ms | 3,079 MiB | 76 ms |
| Older page | 0 ms | 0 | 0 ms |
| Resume crons (warm index) | 0 ms | 0 | 0 ms |
| Resume crons, attribution changed (rebuild) | 6,486 ms | 3,079 MiB | 89 ms |

Process: peak RSS 8,354 MiB; after GC heap 3,268 MiB, RSS 4,489 MiB. Readable, but far over the 512 MiB ceiling that phases 2–3 deliver.

Small run, `--gb 0.02` (0.03 GiB written):

| Step | Time | Bytes read | Longest stall |
| --- | --- | --- | --- |
| Recovery scan (whole file, worst case) | 38 ms | 26.6 MiB | 8 ms |
| Cold read (index, newest page) | 105 ms | 26.6 MiB | 13 ms |
| Older page | 0 ms | 0 | 0 ms |
| Resume crons (warm index) | 0 ms | 0 | 0 ms |
| Resume crons, attribution changed (rebuild) | 62 ms | 26.6 MiB | 7 ms |

Process: peak RSS 150 MiB; after GC heap 27 MiB, RSS 137 MiB. The
attribution-change resume rereads the whole file (one extra index rebuild),
as D1 expects until phase 2.

Phase 2, `--gb 1` (1.01 GiB written) on 2026-12-28, with the machine busy with
other work, so only the ratio to phase 1 on the same machine minutes earlier
means anything:

| Step | Phase 1 | Phase 2 | Bytes read in phase 2 |
| --- | --- | --- | --- |
| Model attribution changed | 10,629 ms | 2 ms | 0 |
| Undo to the middle turn | not measured (a rebuild) | 2 ms | 0 |

After GC the heap is the same (1,090 and 1,094 MiB): phase 2 does not lower
what a reading retains. Phase 3 does.

Phase 3, measured on 2026-12-29 on the same machine with
`--file <transcript> --max-rss 512`, three runs each. The machine
was shared, so the times vary; peak RSS did not follow them:

| Transcript | Peak RSS | Cold read | Longest stall, cold read | RSS after GC |
| --- | --- | --- | --- | --- |
| 1.01 GiB, synthetic seed, 324,800 rows | 198, 200, 202 MiB | 7.0, 6.0, 5.8 s | 165, 6, 2 ms | 164, 164, 165 MiB |
| 3.02 GiB, real seed, 400,823 rows | 204, 207, 204 MiB | 10.8, 11.0, 10.9 s | 2, 2, 2 ms | 194, 196, 197 MiB |
| 4.00 GiB, synthetic seed, 1,293,600 rows | 279, 285, 286 MiB | 28.6, 23.0, 22.0 s | 3,401, 23, 10 ms | 259, 264, 265 MiB |

The 3.4 s stall is unexplained. In 19 more reads of that file, some with another
process writing gigabytes and some with the file out of the page cache, the
longest was 54 ms and a write to the row log took at most 13 ms. The machine's
swap was nearly full, so memory pressure is a likely cause.

Without the worker, the main-thread fallback peaked at 220–236, 225–243 and
376–393 MiB on the same files, three runs each, with stalls of 21–51 ms.

Before the tables moved to typed arrays, the same files peaked at 342–376,
336–376 and 860 MiB (one run), and the fallback at 416–489 MiB on the first two.
Peak RSS was also over the ceiling in about one run in ten on the 3 GiB file
before the worker renewed the normalizer's maps (D3); 56 runs after that stayed
at 345–391 MiB.
