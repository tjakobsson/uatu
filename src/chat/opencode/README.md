# src/chat/opencode/

The OpenCode stack: the loopback server runtime, its chat-service wrapper, and one stack per OpenCode generation (`v1/` and `v2/` hold one provider + normalization mapper per OpenCode generation over a shared normalization core). The generations are described in [docs/architecture/opencode-generations.md](../../../docs/architecture/opencode-generations.md).

## Modules

- `agent-runtime.ts` — wraps the server runtime for the chat service and holds the per-generation provider factories.
- `descriptor.ts` — the agent's id, name and declared login.
- `normalization.ts` — the shared normalization core, at the root of this folder.
- `opencode-service.ts` — the loopback server runtime, which decides the spawned server's generation from its readiness answer.
- `sdk-coverage.ts` — hand-kept annotations for the SDK coverage report.
- `v1/` — the 1.x provider on `@opencode-ai/sdk` and its normalization.
- `v2/` — the 2.x provider on `@opencode/client` and its normalization.
- `v2/session-move.ts` — workspace membership changes and scoped activity checks for arriving sessions.
- `v2/uatu-tools.ts` — Client MCP connections, session attribution and permission handling for Uatu tool groups.
