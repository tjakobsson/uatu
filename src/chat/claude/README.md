# src/chat/claude/

The Claude Code stack: its PATH runtime configuration, sessions, history, models and its own normalization.

## Modules

- `account.ts` — account: what `accountInfo()` says about the login.
- `descriptor.ts` — the agent's id, name and declared login.
- `models.ts` — the model manifest: the fallback picker and context windows, and the model naming helpers. `provider.ts` probes the live catalog.
- `normalization.ts` — Claude Code's own normalization.
- `provider.ts` — per-conversation Claude Agent SDK sessions. The in-memory session ledger retains the last verified cost report for detached display at the native tail, without login plan data. The report ID's opaque ledger suffix lets the receipt replace cumulative totals on return and add a replacement session separately. Restarting the provider starts a new observation period.
- `runtime.ts` — probe runtime and the PATH runtime configuration.
- `sdk-coverage.ts` — hand-kept annotations for the SDK coverage report.
- `thread-page.ts` — bounded transcript reads for earlier visits, including interrupted-reply evidence. The provider attaches the observed session totals at their native position. An opaque ledger ID prevents counting a resumed session twice. The ledger lasts for this provider process, not across a workspace restart.
- `transcript-index.ts` — incremental reading of one transcript file behind every history page, undo turn and paused cron.
- `transcript-one-pass.ts` — one bounded pass over a transcript the index does not hold, stopping once its question is answered.
- `transcript-scan-check.ts` — the debug boot check that the scan worker runs a scan.
- `transcript-scan-worker.ts` — the scan worker's entrypoint.
- `transcript-scan.ts` — the shared worker that reads and parses transcript bytes off the main thread, with an in-thread fallback.
- `transcript-view.ts` — what a read shows of an index's timeline: the staged revert boundary and model attribution, applied without rereading.
- `transcript-warnings.ts` — what the console says when a transcript cannot be read.
- `transcript.ts` — the native-transcript reader.
- `uatu-tools.ts` — One in-process MCP server per Uatu tool group and conversation. Only incoming switches require `thread_read`: before queuing the handoff, check the receiving query's `mcpServerStatus()` for a connected `uatu-thread`. Older CLIs may omit the source or tool list. Ordinary prompts do not wait for MCP discovery.

Replacing a reverted handoff rebuilds its envelope but does not switch
again. If the SDK takes that replacement just as its transport closes,
keep the fork pending. A later transcript read checks the exact prompt
UUID at the revert boundary, including after a workspace restart. The
router still verifies the full delivery before confirming the replacement.
