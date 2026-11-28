## Why

The media HTTP boundary (added after the latest stable release) turned every WebSocket upgrade's connection into a raw tunnel to the private Bun listener, whatever Bun answered. After a refused upgrade, a browser that reuses the connection (WebKit does) sent its next request down that tunnel: it skipped the media writer and was answered as the refused upgrade's URL. In a source-run Hub, WebKit's refused `/_bun/hmr` socket took the shell's state fetch with it, so the page never loaded.

## What Changes

- Only a `101 Switching Protocols` answer makes an upgrade's connection a tunnel. A refused upgrade's final answer is relayed in full with `Connection: close`. The forwarded request asks the application listener to close after its answer (`Connection: …, close`), and when it does, the boundary closes the client connection completely once the answer has drained, even when the client keeps its side open. The boundary does not detect the answer's end itself: the closure relies on Bun's listener closing after a `Connection: close` request, which it does for every answer probed. This covers every `Upgrade` protocol; the application accepts only WebSocket, so other protocols are always refused.
- Informational answers before the final one (Bun sends `100 Continue` for `Expect: 100-continue`) are relayed unchanged, and the decision waits for the final status.
- Bytes the browser sent after its handshake, in the same write or later, are held until the final answer: forwarded in order after a `101`, discarded on refusal. Clients may not send data before a `101`, so the hold is capped at 64 KiB; a client that sends more is closed.
- The client's EOF follows everything the application receives: it is passed on as soon as the request is written when nothing is held, follows the held bytes on a `101`, and is passed on at once after a refusal, so it still ends a refused answer that streams.
- An upgrade request that declares a body (any `Transfer-Encoding`, or a `Content-Length` that is not zero, however spelled) is answered `400` by the boundary and not forwarded. Browsers cannot send one (a WebSocket handshake is a bodyless `GET`, and `fetch` forbids the `Upgrade` header), and Bun's node:http hands such a body to the boundary on a stream the relay does not carry, so forwarding the headers alone would leave the application waiting for it.
- A Host that forms no URL closes the connection before any private connection is opened.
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
