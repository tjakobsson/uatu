# Tasks

## 1. OpenCode move events

- [x] 1.1 Reproduce stale source activity and missing destination activity with the real V2 client against a controlled server in `session-move.test.ts`.
- [x] 1.2 Normalize valid move destinations, verify arrivals and withdraw outgoing activity; check both envelope locations, another running conversation, a stale arrival and background work across stream closure with `bun test src/chat/opencode/v2/session-move.test.ts`.
- [x] 1.3 Verify pending interactions, child sessions, duplicate indications and unavailable activity reads with focused provider/adapter tests. Address any incorrect activity or inventory signals.
- [x] 1.4 Verify what independent OpenCode servers observe with an isolated, approved two-workspace check. Document the observed scope and recovery limits in `docs/CHAT.md` and `docs/architecture/opencode-generations.md`.

## 2. Pending sends

- [x] 2.1 Prevent dispatch after removal during native steer attachment location; verify direct, switched and Send now steers with `bun test src/chat/adapter/dock.test.ts`.
- [x] 2.2 Verify that delayed acceptance and unknown outcomes do not reactivate forgotten work or cause a retry to resend in the Dock tests.
- [x] 2.3 Exercise removal during initial attachment validation and before delayed held delivery through the public adapter. Verify that nothing is sent to a departed conversation and document what happens to held input in `docs/CHAT.md`.

## 3. Integration

- [x] 3.1 Run the adapter, Dock, OpenCode V2 provider, normalization and worker regression suites plus `bun run typecheck`; reconcile review findings and repeat affected checks.
- [x] 3.2 Run `bun run openspec validate fix-opencode-session-movement --strict` and `git diff --check` against the final change.
