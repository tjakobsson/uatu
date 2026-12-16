# Tasks

## 1. Normalization and transcript reading

- [x] 1.1 Add `TranscriptNormalizer` with an id-to-position upsert map; make `normalizeTranscriptEntries` use it
- [x] 1.2 Export `parseTranscriptLine` and make `readSessionTranscript` use it
- [x] 1.3 Add `TranscriptCronFold`; make `transcriptCrons` use it

## 2. History positions

- [x] 2.1 Add `src/chat/history-position.ts` (`TimelinePositions`, cursor encode/resolve, `HistoryChangedError`) with tests
- [x] 2.2 Remove the version-bound page helpers from `history-reuse.ts`; keep `HistoryReuse` for OpenCode

## 3. Transcript index

- [x] 3.1 Add `TranscriptIndex`: offset, identity and tail checks, chunked catch-up, partial lines, rebuild triggers, shared catch-up, work counters
- [x] 3.2 Derive pages, launchers, priced carriers, accounting, reversible turns and crons from one pass
- [x] 3.3 Add `TranscriptIndexes` with the documented retention bound
- [x] 3.4 Tests: appends, partial lines, truncation, replacement, rewrite, boundary, attribution, concurrency, eviction, work counters

## 4. Provider seam

- [x] 4.1 Replace `completeItems` with `facts` and requested `timeline` in `ProviderHistoryPage`
- [x] 4.2 Claude provider: serve `listMessages`, `reversibleContext`, `listPausedWakeups` and finished-subagent `getSession` timestamps from the index; remove the stability loop and `HistoryReuse`; read reversible turn count without cloning
- [x] 4.3 OpenCode V1, OpenCode V2, and Antigravity: position cursors over timeline/row identities; return named facts and return `timeline` only when requested
- [x] 4.4 Adapter: use facts on ordinary pages and request the timeline only where the whole conversation is needed
- [x] 4.5 Seam contract tests across all four providers: page, append, load older, inner-row rewrite refusal, explicit timeline opt-in, timeline snapshot isolation; Claude page cost independent of session size
- [x] 4.6 Regression test: Claude reads succeed while the transcript is appended to

## 5. Client

- [x] 5.1 Redesign loaded-range refresh (`readLoadedConversationRange`, `catchUpLoadedRange`, `ChatEventLog`): read once and replay delivered/server stream events using per-row read positions so the view never jumps backward; unit and E2E tests (`tests/e2e/chat-range-refresh.e2e.ts`)

## 6. Documentation and verification

- [x] 6.1 Update ARCHITECTURE.md, docs/CHAT.md, CLAUDE.md, README.md and GLOSSARY.md
- [x] 6.2 Run affected unit tests and `bun run test:ci` — 13,321 passed, 17 skipped, 1 failed (`site/site.test.ts`: EXDEV renaming `.astro` output into `/tmp` across filesystems; passes 5/5 with same-filesystem `TMPDIR`), plus 1,031/1,031 `src/chat/adapter.test.ts` after the final review fix
- [x] 6.3 Run chat E2E suites — `chat-range-refresh`, `chat-opencode-background`, `chat-claude-polish`, `chat-reversible-history`, `chat-reload-readiness`, `chat` (post-merge: 152 passed, 0 failed; pre-merge also ran `chat-sync-scroll` and `chat-touch`, 188 passed)
- [x] 6.4 Record before/after benchmark numbers
- [x] 6.5 `openspec validate fast-claude-history-loading --strict`, `bun run typecheck`, `bun run audit`, `bun run check:licenses`

## Evidence

Synthetic transcripts from the investigation's generator (assistant/tool
turns with 1–60 KB tool output and an Agent launch every 40 turns), measured
on a shared, loaded development machine:

| Transcript | Measure | Before | After |
| --- | --- | --- | --- |
| 5k lines, 15 MB | adapter first open | 249 ms | 107 ms |
| | reopen | 196 ms | 7 ms |
| | older page | 47 ms | 7 ms |
| 20k lines, 59 MB | adapter first open | 2,890 ms | 299 ms |
| | reopen | 2,252 ms | 7 ms |
| | older page | 2,588 ms | 6 ms |
| 50k lines, 146 MB | adapter first open | 18,531 ms | 725 ms |
| | reopen | 17,458 ms | 11 ms |
| | older page | 15,280 ms | 9 ms |
| | one-shot normalization | 13,923 ms | 110 ms |
| | older page after an append | 409 | served |
| 20k lines, append every 250 ms | first page | failed after 30.9 s | 205 ms |
| 50k lines, append every 100 ms | first page | not measured | 476 ms |

Most of the remaining first-open time at 50k lines is the 81 subagent
transcript reads that attribution makes (out of scope here). A retained
50k-line index holds about 108 MB of heap; the old path allocated at least
220 MB transiently on every read.
