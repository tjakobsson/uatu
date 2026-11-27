## Why

The media HTTP boundary (added after the latest stable release) turned every WebSocket upgrade's connection into a raw tunnel to the private Bun listener, whatever Bun answered. After a refused upgrade, a browser that reuses the connection (WebKit does) sent its next request down that tunnel: it skipped the media writer and was answered as the refused upgrade's URL. In a source-run Hub, WebKit's refused `/_bun/hmr` socket took the shell's state fetch with it, so the page never loaded.

## What Changes

- Only a `101 Switching Protocols` answer makes an upgrade's connection a tunnel. A refused upgrade's answer is relayed in full with `Connection: close`, and the connection then closes completely, even when the client keeps its side open. This covers every `Upgrade` protocol; the application accepts only WebSocket, so other protocols are always refused.
- Bytes the browser sent after its handshake, in the same write or later, reach the private listener only after a `101`; on refusal they are discarded.
- The client's EOF still ends a refused upgrade's answer that streams, as it did through the tunnel, including an EOF sent before the answer began.
- Successful upgrades, media framing and cancellation, SSE, TLS and graceful/forced shutdown keep their behavior.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `media-delivery`: the media transport adaptation requirement now states how the boundary ends a refused upgrade, beside the unchanged accepted-upgrade behavior.

## Impact

- Code: `src/server/media-http-boundary.ts` (the upgrade path every Hub and session listener uses).
- Tests: `src/server/media-http-boundary.test.ts`, `src/hub/media-boundary-regressions.integration.test.ts`, `tests/e2e/hub-refused-upgrade-webkit.e2e.ts`, and the shared raw-connection helper `tests/raw-http-connection.ts`.
- Docs: `ARCHITECTURE.md` (media-boundary section and the e2e setup guidance for Hub specs).
- Clients: a refused upgrade now ends its connection, so a client retries on a fresh one. No API or dependency change.
