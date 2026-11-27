## 1. Refused upgrades end their connection

- [x] 1.1 Relay a non-101 upgrade answer with `Connection: close` and stop tunnelling, verified by the refused-upgrade tests in `src/server/media-http-boundary.test.ts` (complete body, then closure; the next request on the connection is never forwarded or answered) and `src/hub/media-boundary-regressions.integration.test.ts` (a refused terminal upgrade, then state on the same connection).
- [x] 1.2 Fully close a refused upgrade's connection once its answer has drained, verified by "graceful stop completes after a refused upgrade whose client keeps its side open".
- [x] 1.3 Implement the upgrade as the phase table in `src/server/media-http-boundary.ts` (connecting, pending, accepted, refused), holding what the browser sends after its handshake until the final answer, verified by "bytes sent with a refused handshake never reach the private listener, whatever the protocol" (WebSocket and h2c), "a refused upgrade sends the private listener only its own request", "bytes written while a refused upgrade's answer is pending never reach the private listener" and "bytes held while a 101 is pending reach the tunnel in order, before the client's EOF" (both wait for the boundary's `media.upgrade_held_bytes` gauge), "bytes sent with an accepted handshake reach the WebSocket after its 101", and "held input past the limit closes the connection, so its EOF cannot wait behind unread bytes".
- [x] 1.4 Order the client's EOF after everything the application receives, verified by "a client's EOF before the private connection is up still delivers the whole request first", "a frame and EOF sent with the handshake reach the WebSocket, the frame first", "a client's EOF before any answer, with nothing held, reaches the application at once" (which waits for the application's request to abort), "a client's EOF behind held bytes reaches the application when the upgrade is refused" and "a client's EOF after the answer began ends a refused upgrade's streaming answer".
- [x] 1.5 Relay informational answers and decide on the final status, verified by "an informational answer before a refusal is relayed, and the final answer still ends the connection" and "an informational answer before a 101 still opens the tunnel"; refuse an upgrade request that declares a body with 400, verified by "an upgrade request with a body is refused before it reaches the application".
- [x] 1.6 Cover WebKit's connection reuse through the Hub, verified by `tests/e2e/hub-refused-upgrade-webkit.e2e.ts` (`[200, 200, 200]`).
- [x] 1.7 Share the raw-socket wire setup of both unit suites in `tests/raw-http-connection.ts`, verified by both suites passing with it.
- [x] 1.8 Record the rule, including the phase rules, the hold limit and the refusal of upgrade requests with a body, in `ARCHITECTURE.md`'s media-boundary section and name the Hub fixture exception in its e2e guidance, verified by review against the code and `tests/e2e/hub-fixtures.ts`.

## 2. Verification

- [x] 2.1 Run `bun run typecheck`, `bun run test:ci`, the media/base-path/Hub e2e files, `openspec validate fix-media-boundary-refused-upgrade --strict` and `tests/openspec-discipline.test.ts`, and verify they pass apart from known machine-local failures.

## Workflow follow-up

- Sync the `media-delivery` delta into `openspec/specs/` and archive the change before the final merge.
