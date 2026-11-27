## 1. Refused upgrades end their connection

- [x] 1.1 Relay a non-101 upgrade answer with `Connection: close` and stop tunnelling, verified by the refused-upgrade tests in `src/server/media-http-boundary.test.ts` (complete body, then closure; the next request on the connection is never forwarded or answered) and `src/hub/media-boundary-regressions.integration.test.ts` (a refused terminal upgrade, then state on the same connection).
- [x] 1.2 Fully close a refused upgrade's connection once its answer has drained, verified by "graceful stop completes after a refused upgrade whose client keeps its side open".
- [x] 1.3 Hold what the browser sends after its handshake and forward it only after a 101, for any `Upgrade` protocol, verified by "bytes sent with a refused handshake never reach the private listener, whatever the protocol" (WebSocket and h2c), "a refused upgrade sends the private listener only its own request", "bytes written while a refused upgrade's answer is pending never reach the private listener" (which waits for the boundary to pass on the client's EOF that follows the bytes, and fails when held bytes are forwarded) and "bytes sent with an accepted handshake reach the WebSocket after its 101".
- [x] 1.4 Pass the client's EOF to the application at once, verified by "a client's EOF after the answer began ends a refused upgrade's streaming answer" and "a client's EOF before any answer reaches the application at once" (which waits for the application's request to abort).
- [x] 1.5 Relay informational answers and decide on the final status, verified by "an informational answer before a refusal is relayed, and the final answer still ends the connection" and "an informational answer before a 101 still opens the tunnel".
- [x] 1.6 Cover WebKit's connection reuse through the Hub, verified by `tests/e2e/hub-refused-upgrade-webkit.e2e.ts` (`[200, 200, 200]`).
- [x] 1.7 Share the raw-socket wire setup of both unit suites in `tests/raw-http-connection.ts`, verified by both suites passing with it.
- [x] 1.8 Record the rule, including that an upgrade request's own body is not forwarded, in `ARCHITECTURE.md`'s media-boundary section and name the Hub fixture exception in its e2e guidance, verified by review against the code and `tests/e2e/hub-fixtures.ts`.

## 2. Verification

- [x] 2.1 Run `bun run typecheck`, `bun run test:ci`, the media/base-path/Hub e2e files, `openspec validate fix-media-boundary-refused-upgrade --strict` and `tests/openspec-discipline.test.ts`, and verify they pass apart from known machine-local failures.

## Workflow follow-up

- Sync the `media-delivery` delta into `openspec/specs/` and archive the change before the final merge.
