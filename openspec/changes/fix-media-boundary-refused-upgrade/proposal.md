## Why

The media HTTP boundary (added after the latest stable release) turned every WebSocket upgrade's connection into a raw tunnel to the private Bun listener, whatever Bun answered. After a refused upgrade, a browser that reuses the connection (WebKit does) sent its next request down that tunnel: it skipped the media writer and was answered as the refused upgrade's URL. In a source-run Hub, WebKit's refused `/_bun/hmr` socket took the shell's state fetch with it, so the page never loaded.

## What Changes

- Only a `101 Switching Protocols` answer makes an upgrade's connection a tunnel. A refused upgrade's final answer is relayed in full with `Connection: close`. The boundary finds the answer's end from its framing (no body for HEAD, 204 and 304; a single `Content-Length` of at most 15 significant digits; the end of a chunked body and its trailers, with CRLF line ends, chunk sizes of at most 13 significant hex digits and `;`-introduced extensions; otherwise, or when those rules are broken, the application closing) and then closes the application connection at once and the client connection once the answer has drained, even when either keeps its side open. Writes to the client honour backpressure: the application side is paused until the client drains. An answer header block that would grow past 64 KiB closes both connections before more of it is kept. Framing header values are trimmed of spaces and tabs only, a transfer-coding list frames the body only when every element is a plain token and `chunked` is only last, and malformed framing (a folded or malformed header line, a bare CR or LF, or an invalid framing value) breaks the framing, even of a HEAD, 204 or 304 answer. Bun's listener does not always close after `Connection: Upgrade, close` (Bun 1.4.2, within the supported range, closes only for exactly `close`), so the boundary does not depend on it, though it still asks. This covers every `Upgrade` protocol; the application accepts only WebSocket, so other protocols are always refused.
- Informational answers before the final one (Bun sends `100 Continue` for `Expect: 100-continue`) are relayed unchanged, and the decision waits for the final status.
- Bytes the browser sent after its handshake, in the same write or later, are held until the final answer: forwarded in order after a `101`, discarded on refusal. Clients may not send data before a `101`, so the hold is capped at 64 KiB; a client that would exceed it, including with bytes sent with the handshake, is closed before they are held.
- The client's EOF follows everything the application receives: it is passed on as soon as the request is written when nothing is held, follows the held bytes on a `101`, and is passed on at once after a refusal, so it still ends a refused answer that streams.
- An upgrade request that declares a body (any `Transfer-Encoding`, more than one `Content-Length` even if all are zero, or a `Content-Length` that is not zero, however spelled) is answered `400` by the boundary and not forwarded. A non-numeric `Content-Length` is already rejected by the public HTTP parser, whose own `400` also says `Connection: close` before the connection closes. Browsers cannot send one (a WebSocket handshake is a bodyless `GET`, and `fetch` forbids the `Upgrade` header), and Bun's node:http hands such a body to the boundary on a stream the relay does not carry, so forwarding the headers alone would leave the application waiting for it.
- A Host that forms no URL closes the connection before any private connection is opened.
- The Hub and session pass their process metrics registries to the boundary, so its gauges (`media.http_backpressure_active` and the upgrade gauges) are recorded in production; before, neither passed one.
- An answer head the application leaves unfinished (no CRLF CRLF, for example bare LF line ends) is relayed as it came when the application closes, then the connection is retired. On a tunnel, the application's end of its side reaches the client at once.
- One function retires the client side in every phase (open, draining, lingering, destroyed). After the answer, an ended connection lingers for up to 2 seconds, reading and discarding client input, so later client bytes cannot reset it before the answer arrives; graceful stop does not wait for it, and a connection still draining when stop starts skips lingering. An application that closes an accepted tunnel retires the client side the same way. Once retiring starts, client input is discarded rather than held. A failing application connection ends the client side through the same draining path. A refusal's well-formed `Connection` field is replaced whole, continuation lines included (malformed lines, judged by the same rule as framing, are passed through), a malformed status line, even one beginning like a `101`, is relayed as a close-delimited refusal and never opens a tunnel, and a folded header line breaks the framing even for a bodyless answer.
- On a `101`, the held client bytes (a bounded queue of at most 64 KiB) and then any held EOF are forwarded to the application, the `101` and what followed it are written to the client with backpressure, and the tunnel starts only once that write has been flushed to the client (its write callback), the application's side not being read further before then; and an application that closes its side does not cut what is still queued for the client.
- The boundary's own 400 is retired the same way, so a body the client is still sending cannot reset it. A private error starts retiring at once, without waiting for its deferred close.
- Successful upgrades keep their protocol behavior and the application's close semantics; only the TCP retirement of their client connection follows the shared drain-and-linger rule. Media framing and cancellation, SSE, TLS and graceful/forced shutdown keep their behavior.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `media-delivery`: the media transport adaptation requirement now states how the boundary ends a refused upgrade, beside the accepted-upgrade behavior, whose protocol and close semantics are unchanged.

## Impact

- Code: `src/server/media-http-boundary.ts` (the upgrade path every Hub and session listener uses) and `src/server/upgrade-framing.ts` (its HTTP framing parsers).
- Tests: `src/server/media-http-boundary.test.ts`, `src/hub/media-boundary-regressions.integration.test.ts`, `tests/e2e/hub-refused-upgrade-webkit.e2e.ts`, the shared raw-connection helper `tests/raw-http-connection.ts`, and the raw private-listener harness `tests/private-listener-boundary.ts`.
- Docs: `ARCHITECTURE.md` (media-boundary section and the e2e setup guidance for Hub specs).
- Clients: a refused upgrade now ends its connection, so a client retries on a fresh one. No API or dependency change.
