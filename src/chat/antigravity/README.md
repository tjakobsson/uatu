# src/chat/antigravity/

The Antigravity stack.

## Modules

- `catalog.ts` — models and thinking levels.
- `connection.ts` — one `agy acp` process over the official ACP SDK, owned from spawn to group cleanup.
- `descriptor.ts` — the agent's id, name and declared login.
- `normalization.ts` — normalization.
- `prices.ts` — the generated models.dev snapshot.
- `pricing.ts` — turn cost from the `prices.ts` snapshot.
- `provider.ts` — a process per live conversation and replay history.
- `runtime.ts` — the `agy` PATH runtime.
- `sdk-coverage.ts` — hand-kept annotations for the SDK coverage report.
- `transcript.ts` — `agy`'s own transcript, read-only, for what replay omits.
