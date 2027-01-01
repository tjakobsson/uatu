# src/chat/claude/

The Claude Code stack: its PATH runtime configuration, sessions, history, models and its own normalization.

## Modules

- `account.ts` — account: what `accountInfo()` says about the login.
- `descriptor.ts` — the agent's id, name and declared login.
- `models.ts` — the model manifest: the fallback picker and context windows, and the model naming helpers. `provider.ts` probes the live catalog.
- `normalization.ts` — Claude Code's own normalization.
- `provider.ts` — per-conversation Claude Agent SDK sessions.
- `runtime.ts` — probe runtime and the PATH runtime configuration.
- `sdk-coverage.ts` — hand-kept annotations for the SDK coverage report.
- `thread-page.ts` — bounded transcript reads for earlier visits, including interrupted-reply evidence.
- `transcript-index.ts` — incremental reading of one transcript file behind every history page, undo turn and paused cron.
- `transcript-one-pass.ts` — one bounded pass over a transcript the index does not hold, stopping once its question is answered.
- `transcript-scan-check.ts` — the debug boot check that the scan worker runs a scan.
- `transcript-scan-worker.ts` — the scan worker's entrypoint.
- `transcript-scan.ts` — the shared worker that reads and parses transcript bytes off the main thread, with an in-thread fallback.
- `transcript-view.ts` — what a read shows of an index's timeline: the staged revert boundary and model attribution, applied without rereading.
- `transcript-warnings.ts` — what the console says when a transcript cannot be read.
- `transcript.ts` — the native-transcript reader.
- `uatu-tools.ts` — One in-process MCP server per Uatu tool group and conversation.
