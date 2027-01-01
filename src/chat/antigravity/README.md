# src/chat/antigravity/

The Antigravity stack.

## Modules

- `catalog.ts` — models and thinking levels.
- `connection.ts` — one `agy acp` process over the official ACP SDK, owned from spawn to group cleanup.
- `descriptor.ts` — the agent's id, name and declared login.
- `handoff.ts` — translates the first ACP execution evidence or refusal into a switch outcome.
- `normalization.ts` — normalization.
- `prices.ts` — the generated models.dev snapshot.
- `pricing.ts` — turn cost from the `prices.ts` snapshot.
- `provider.ts` — a process per live conversation and replay history.
- `runtime.ts` — the `agy` PATH runtime.
- `sdk-coverage.ts` — hand-kept annotations for the SDK coverage report.
- `thread-mcp.ts` — authenticated HTTP MCP for the registry's `thread_read` only.
- `thread-pages.ts` — indexes the native replay for bounded reads of an unchanged visit.
- `transcript.ts` — `agy`'s own transcript, read-only, for what replay omits.

## Handoff admission

The provider rechecks the destination's live MCP discovery after preparing
configuration and attachments. A disconnect blocks the switch, not ordinary
chat. After dispatch, an internal RPC error is not proof of refusal: the
prompt may already be recorded. Reconcile against a fresh replay before
allowing another submission.

## History lookup

When `thread_read` is registered and ACP advertises HTTP MCP, `session/new`
and `session/load` each receive a fresh loopback URL and bearer credential.
Listing starts no listener. Nothing is written to `agy` settings. Discovery
can run during setup; a read requires the successful ACP answer and uses
only that process's `antigravity:<sessionId>`. The shared reader checks
current ownership. A permission title is not proof of the server's identity:
MCP requests use the same permission cards as other tools.

`agent-switch` indicates support for switching away; `uatu-tools` reports
advertised HTTP support and discovery availability, not permission to read.
An installation without HTTP MCP supports ordinary chat but cannot receive
a switch.
Before a switch, check `threadLookupReady(nativeSessionId)` for a live,
bound process that completed MCP initialization and `tools/list`. Missing
support or discovery produces a warning and leaves ordinary chat usable.
Explicit disconnect revokes discovery until a new handshake. Cancellation,
setup failure, timeout, idle release, exit and shutdown stop the listener
and abort outstanding reads. The next load uses new credentials, never a
replayed prompt.

For handoff and lookup, the provider remembers interrupted input positions
per native session, not reply text. This survives ACP process replacement
and `session/load` while the workspace provider is alive. ACP replay alone
cannot recover earlier stop reasons after a workspace restart.

While logged out, transcript tools have synthetic IDs. A saved ACP prefix
that cannot be verified across those IDs appears as an unavailable visit
in thread history. A changed cursor within the same representation still
requires a refresh.
