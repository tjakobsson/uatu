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
- `transcript-index.ts` — incremental reading of one transcript file behind every history page, undo turn and paused cron.
- `transcript-scan-check.ts` — the debug boot check that the scan worker runs a scan.
- `transcript-scan-worker.ts` — the scan worker's entrypoint.
- `transcript-scan.ts` — the shared worker that reads and parses transcript bytes off the main thread, with an in-thread fallback.
- `transcript.ts` — the native-transcript reader.
- `uatu-tools.ts` — One in-process MCP server per Uatu tool group and conversation.
