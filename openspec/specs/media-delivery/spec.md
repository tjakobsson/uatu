# media-delivery Specification

## Purpose
Deliver permitted workspace audio and video as independently cancellable HTTP responses that support seeking without transporting or buffering complete media files in application state.

## Requirements

### Requirement: Media bytes have an independent authenticated HTTP path

Media GET/HEAD SHALL use revision-bound routes under the workspace base path, enforcing authentication, indexed membership, current exposure policy, and realpath containment. Each method SHALL have explicit machine-checkable non-public exclusions. Bytes MUST NOT enter document JSON, personal state, or pushed events. Documented, HTTP-contract-tested delivery SHALL be internal and child-proxied; child operations MUST NOT enter public OpenAPI or expand the Hub API.

#### Scenario: Resolve a permitted revision without visibility-based denial
- **WHEN** a media request identifies a watched root, root-relative path, and file revision within its session epoch
- **THEN** those identifiers select the authenticated, indexed, exposed, realpath-contained representation
- **AND** hiding Gitignored files SHALL NOT by itself deny an otherwise permitted authenticated request

#### Scenario: Maintain internal route and public payload contracts
- **WHEN** public personal-state or forwarded live-payload changes are made
- **THEN** existing publication and revision rules SHALL govern those changes, without publishing child media operations

#### Scenario: Media route coverage preserves the internal boundary
- **WHEN** route coverage classifies GET/HEAD media delivery
- **THEN** both methods are covered by explicit internal exclusions and no public OpenAPI media operation is introduced

#### Scenario: The approved media transport adaptation preserves the application listener contract
- **WHEN** the child or Hub writes a media response through the shared narrow node:http boundary on Bun 1.4.4
- **THEN** the same actual product route, browser URL/origin, base path, authentication, and child-token brokering remain authoritative
- **AND** existing normal HTTP, early-flushed SSE, accepted terminal/WebSocket upgrades, TLS, client-IP/rate-limit context, readiness, and graceful/forced shutdown retain their behavior without an additional browser-facing port
- **AND** child and internal listeners stay loopback-isolated and untrusted forwarding headers cannot forge client context
- **AND** source, E2E, and compiled delivery exercise that same product boundary with bounded writes and cancellation

#### Scenario: A refused upgrade ends its connection
- **WHEN** the application gives an upgrade request through the boundary, for WebSocket or any other protocol, a final answer other than `101 Switching Protocols`
- **THEN** the boundary writes toward the client any informational (1xx) answers before it unchanged, then that final answer with its well-formed `Connection` field, continuation lines included, replaced by `Connection: close`; only header lines are rewritten, never the status line; a `Connection` field followed by a continuation line with any byte other than visible characters, obs-text, spaces and tabs, and malformed lines such as one with whitespace before its colon or a bare CR or LF in its value, are passed through unchanged (the same line rule decides framing)
- **AND** the boundary writes the complete answer toward the client unless the application connection fails before it has all been sent, in which case it writes what it had already received from the application (see "A failing application connection still lets the client drain"), the application ends its side early, before the end its framing gives (then it writes only the bytes received before that end), or an abort ends the connection
- **AND** a request the client sends next on that connection SHALL NOT be answered as, or correlated with, the refused upgrade
- **AND** once that answer is complete, the boundary closes the application connection at once, since the application has nothing more to send on it, and ends the client connection's write side once its writes toward the client have completed locally (handed to the operating system, as for the `101`, which does not mean the client has received them), even if either keeps its side open
- **AND** the ended client connection then retires gracefully, lingering so input the client sent after the upgrade does not reset the connection before the answer arrives (see "A connection the relay ends otherwise retires gracefully")
- **AND** an abort takes precedence over delivering the answer: if one of the aborts in "Some failures abort the connection at once" happens while the answer is still being relayed or drained, for example the client connection fails, the boundary destroys the connection at once without relaying the rest

#### Scenario: A failing application connection still lets the client drain
- **WHEN** the application connection fails, for example with a reset, while bytes are queued for the client, whether or not its close has followed yet
- **THEN** the boundary ends the client connection the same way as when the application ends its side or closes it: what the boundary had received from the application, and so queued, is written toward the client, and those writes complete locally before the client connection's write side ends, while anything the application sent that the boundary had not yet read is lost with the failed connection, and whatever client input was held for an answer is released; a client end of input arriving from then on is neither held nor forwarded
- **AND** from then on, client input is read and discarded instead of held, so it cannot trigger the hold limit and cut what is queued, including informational answers sent before any final answer

#### Scenario: The boundary finds the end of a refused answer
- **WHEN** the boundary receives a refused upgrade's final answer whose framing is well formed: no body for a HEAD request or a 204 or 304 status, a single `Content-Length` of at most 15 significant digits, or a chunked body
- **THEN** it determines where the answer ends from that framing (after the headers, after that many body bytes, or after the terminating zero-size chunk and trailers, however the bytes are split), whether or not the application closes its connection
- **AND** there the boundary closes the application connection at once and retires the client connection gracefully: its queued writes complete locally, then its write side is ended and it lingers (see "A connection the relay ends otherwise retires gracefully")
- **AND** a chunked body counts as framed only if every line ends with CRLF, every chunk size has at most 13 significant hex digits, anything after a size is one or more extensions, each `;` then a token name, optionally `=` and a token or quoted-string value, with spaces or tabs allowed around `;` and `=` but never at the line's end, and every trailer line is a well-formed field line; extension and trailer lines may be of any length
- **AND** framing header values are trimmed of HTTP whitespace (spaces and tabs) only; other whitespace, such as a no-break space, is not trimmed, and the remaining value must match its field's grammar or the framing is broken
- **AND** every header and trailer field value, and the status line's reason phrase, may hold only visible characters, obs-text, spaces and tabs; any other byte, such as NUL or DEL, breaks the framing
- **AND** a `Transfer-Encoding` frames the body as chunked only if every listed coding is a plain token, without parameters or empty elements, and `chunked` appears only as the last; a `Content-Length` beside it is still validated, and when both are valid the `Transfer-Encoding` delimits the body of an answer that can carry one (a HEAD request or a 204 or 304 status has none either way)

#### Scenario: A refused answer without usable framing ends at the application's EOF or close
- **WHEN** the boundary receives a refused upgrade's final answer that can carry a body (not one to a HEAD request or with a 204 or 304 status) and has no body framing (no `Content-Length` or `Transfer-Encoding`, or a `Transfer-Encoding` whose last coding is not `chunked`), or any refused final answer whose framing is malformed (a final answer whose status line is a well-formed `101` opens a tunnel instead, and its framing is never judged)
- **THEN** the boundary relays the answer until the application ends its side (its EOF) or closes its connection, and the answer is complete then: the boundary does not wait for its own writes toward the application to drain before ending it
- **AND** malformed framing counts even for a HEAD request or a 204 or 304 status: a folded (obs-fold) header line anywhere in the answer's header block, a bare CR or LF anywhere in it, a header line that is not a field name directly followed by a colon (such as a name with whitespace before its colon), a field value with a byte the field-value rule excludes, or an invalid `Transfer-Encoding` or `Content-Length` value; only well-formed framing on those answers means no body

#### Scenario: A client that reads slowly gets the whole refused answer
- **WHEN** a client reads a refused upgrade's answer slowly while keeping its side open
- **THEN** the boundary stops reading the application's answer while the client is not taking it, instead of buffering it
- **AND** the boundary writes the complete answer toward the client, and those writes complete locally before it ends the client connection's write side, unless the application connection fails first or the application ends its side early (then it writes what it had already received from the application) or an abort ends the connection

#### Scenario: Some failures abort the connection at once
- **WHEN** held client input would pass 64 KiB (including bytes that arrive with the handshake), an answer's header block would pass 64 KiB, the client connection fails (for the boundary's own 400, also an error on the request stream that carries the declared body), or an upgrade request's Host forms no URL (and it declares no body; one that does gets the boundary's 400 instead)
- **THEN** the boundary destroys the client connection at once, without draining what is queued or lingering, and closes any application connection with it
- **AND** this takes precedence over every graceful ending: an abort during a refused answer's relay, its drain or its linger destroys the connection at once, and nothing more of the application's answer is processed after it, not even a late `101` or an unfinished answer head the application's end would otherwise relay, so nothing more is written toward the client or counted as answer bytes

#### Scenario: A connection the relay ends otherwise retires gracefully
- **WHEN** a connection the boundary's relay owns ends for any reason other than those aborts: a refused answer is complete, the application connection fails or closes, the application ends its side of a tunnel, or the boundary has answered an upgrade request that declares a body with its 400
- **THEN** the boundary's queued writes toward the client complete locally, the boundary ends the client connection's write side, and the connection lingers, reading and discarding what the client still sends, until the client ends or closes it or for at most 2 seconds
- **AND** from the moment retiring starts, as with an abort, nothing more of the application's answer is read, parsed, taken or relayed: no further answer head, no unfinished head, and no more of a refusal's body, whose framing is no longer tracked
- **AND** requests the public HTTP parser rejects never reach the relay

#### Scenario: Shutdown ends upgrade connections that are still retiring
- **WHEN** the boundary is stopped while upgrade connections it retires are still open, draining or lingering
- **THEN** a graceful stop destroys lingering connections at once instead of waiting for them, and lets a connection still draining finish its queued writes, then destroys it without lingering
- **AND** a forced stop destroys the connections directly, without draining or lingering

#### Scenario: A malformed status line never opens a tunnel
- **WHEN** the application's answer to an upgrade request has a status line that is not `HTTP/1.` and one digit, a space and a three-digit status, optionally followed by a space and a reason phrase of only visible characters, obs-text, spaces and tabs
- **THEN** the boundary relays it as a refusal whose framing is broken, complete at the application's EOF or close, and never opens a tunnel, even if it begins like a `101`

#### Scenario: An answer head that never ends is relayed at the application's EOF or close
- **WHEN** the application ends its side (its EOF), closes or fails before its answer's header block has ended with CRLF CRLF, for example because it uses bare LF line ends, and the block is within 64 KiB
- **THEN** the boundary relays the bytes it received as they came, as a refusal whose framing is broken, and then retires the client connection, without waiting, on an EOF, for its own writes toward the application to drain

#### Scenario: An oversized answer header block closes both connections
- **WHEN** a header block of the application's answer to an upgrade request, counted with its terminating blank line, exceeds 64 KiB, whether it arrives over several reads or completes within one
- **THEN** the boundary closes the client connection and the application connection without ever keeping more than 64 KiB of that block, or searching past that budget for the block's end

#### Scenario: Bytes after a refused handshake are not forwarded
- **WHEN** a client sends bytes after its upgrade request's headers, in the same write or later, and the upgrade is refused
- **THEN** those bytes SHALL NOT reach the application listener

#### Scenario: Input held for an answer is bounded
- **WHEN** a client sends more than 64 KiB after its upgrade request's headers before the final answer, while the boundary has not started retiring the connection (after that, client input is discarded rather than held)
- **THEN** the boundary closes the connection, ending the application's request, without holding more than 64 KiB or pausing reads, including bytes that arrive with the handshake

#### Scenario: An upgrade request whose Host forms no URL is closed
- **WHEN** an upgrade request that declares no body has a Host header that cannot form the request's public URL
- **THEN** the boundary closes the connection at once, without opening a connection to the application
- **AND** a request that also declares a body is not closed this way: it gets the boundary's 400 and is retired gracefully (see "An upgrade request with a body is refused at the boundary")

#### Scenario: An upgrade request with a body is refused at the boundary
- **WHEN** an upgrade request that reaches the boundary carries a `Transfer-Encoding`, more than one `Content-Length` (even if all are zero), or a `Content-Length` that is not a run of decimal digits worth zero (`0` and `00` are both zero) once spaces and tabs around it are trimmed (no other whitespace)
- **THEN** the boundary answers `400 Bad Request` with `Connection: close` and retires the connection like a refused upgrade's (see "A connection the relay ends otherwise retires gracefully"): what of the body the client is still sending gets delivered to the boundary is discarded, so it does not reset the connection (once the 400's write side has ended, Bun may stop delivering the rest), and once the 400 has drained, the connection lingers until the client ends it or for at most 2 seconds
- **AND** nothing reaches the application, and this rule applies before the Host is checked, so a request that declares a body is refused with this 400 even if its Host forms no URL

#### Scenario: The public HTTP parser rejects an upgrade request's framing first
- **WHEN** the public listener's HTTP parser rejects an upgrade request with a non-numeric `Content-Length` before the boundary sees it
- **THEN** the client receives that parser's `400` answer, marked `Connection: close`, and the connection closes
- **AND** for any upgrade request the public parser rejects, the request never reaches the relay, so no connection to the application is opened; the boundary does not own that parser's answers

#### Scenario: The client's end of input follows what the application receives
- **WHEN** the client ends its side of an upgrade's connection that the boundary forwards to the application (not one it rejects itself, such as an upgrade request with a body), before the boundary starts retiring the connection (after that, the end of input is neither held nor forwarded)
- **THEN** the end of input is passed toward the application after the complete upgrade request and after every byte of the client's that it receives
- **AND** while the answer is pending and nothing is held, or once the upgrade is refused, the end of input is passed on without waiting, so a refused answer that streams is ended
- **AND** if bytes are held for a possible 101, the end of input waits for the final answer and, on a 101, follows those bytes
- **AND** once a refused answer is complete, the application connection is destroyed at once, so an end of input passed toward it shortly before may never reach it; the application has given its whole answer by then, so it no longer matters

#### Scenario: An accepted upgrade keeps its protocol behavior
- **WHEN** the application accepts an upgrade request with `101 Switching Protocols`, after any informational answers
- **THEN** the connection carries the upgraded protocol in both directions, including bytes the client sent after its handshake, in order, with the same handlers and public context, and the WebSocket protocol and the application's close semantics are unchanged
- **AND** the TCP retirement of the client connection follows the same drain-and-linger rule as a refused upgrade's
- **AND** on the `101`, the client bytes held so far (at most 64 KiB) and then any held end of input are forwarded to the application, the `101` and what followed it are written to the client with backpressure, and the tunnel starts only once that write has completed locally (its write callback: the bytes are handed to the operating system, which does not mean the client has received them), and only if the relay has not retired meanwhile (an abort included) and neither connection is destroyed, the application's side not being read further before then; and when the relay observes the application's end of its side, that end of input is passed to the client after what was relayed before it, without waiting for writes toward the application to drain, and the tunnel ends there, as an application's half-close did before the boundary: the client connection starts retiring at once and the application connection is closed, without waiting for writes toward the application to flush, so client bytes the relay has not forwarded by then are not delivered; the relay observes that end only when it reads it, which backpressure toward the client can delay, so client bytes forwarded before then may still reach the application after it ended its side; when the application closes, what is already queued for the client is still written toward it, completing locally, after which the client connection is retired like a refused one (lingering at most 2 seconds), even if the client keeps its side open

#### Scenario: An ignored audio file is requested
- **WHEN** an authenticated client requests an indexed, permitted ignored audio file
- **THEN** its bytes are delivered independently of document rendering and live events
- **AND** selecting a different visibility setting in another client does not change the request's authorization

#### Scenario: Two roots have the same relative path
- **WHEN** two watched roots contain `renders/test.wav`
- **THEN** the requested root identity selects exactly one file
- **AND** delivery does not fall back to the other root

#### Scenario: A file is not permitted
- **WHEN** a request targets an excluded, out-of-root, symlink-escaping, or unindexed file
- **THEN** the system refuses delivery without streaming its contents

#### Scenario: Authentication has expired
- **WHEN** a new media or range request arrives without valid workspace access
- **THEN** the request is refused through the normal Hub authentication boundary
- **AND** no child credential is exposed to the browser

#### Scenario: A render captured from a live write is delivered
- **WHEN** an authenticated client requests `build/renders/take-5.wav`, which was indexed from a live write inside an unlisted ignored folder
- **THEN** its bytes are delivered
- **AND** the file stays indexed for the rest of the session even if later writes fill the live-write window

### Requirement: Media delivery defines range and HEAD semantics

Media delivery SHALL implement full GET, single-range GET, unsatisfiable-range, and HEAD responses with exact representation metadata. Malformed or multiple ranges SHALL fall back to full delivery; the Hub SHALL preserve these semantics without compression or byte transformation.

#### Scenario: Deliver full and partial media representations
- **WHEN** a successful GET is full or carries a satisfiable single explicit, open-ended, or suffix range
- **THEN** full delivery returns 200, media MIME type, representation byte length, and `Accept-Ranges: bytes`; ranged delivery returns 206 with exact `Content-Range` and `Content-Length` for its bytes

#### Scenario: Reject an unsatisfiable range without a media body
- **WHEN** a single range cannot be satisfied
- **THEN** the response is 416 with `Content-Range: bytes */size` and no media body

#### Scenario: Preserve metadata and fallback semantics through the Hub
- **WHEN** HEAD, malformed Range, or multiple ranges are requested
- **THEN** HEAD ignores Range and returns full metadata without a body; malformed or multiple ranges receive the normal full representation
- **AND** the Hub preserves these and successful GET semantics without compression or byte transformation

#### Scenario: The player seeks into a clip
- **WHEN** the player requests `bytes=1024-2047` from a sufficiently large file
- **THEN** it receives exactly 1024 bytes with 206 and the matching range/length headers
- **AND** the full clip is not read into application memory

#### Scenario: The player requests the end of a file
- **WHEN** the player sends a valid suffix range
- **THEN** the response contains the corresponding final bytes with correct total size

#### Scenario: A range starts past the end
- **WHEN** a range's first position is beyond the representation length
- **THEN** the response is 416 with the actual total size and no media body

#### Scenario: A client requests metadata only
- **WHEN** HEAD is requested, with or without Range
- **THEN** the response describes the full representation and has no body

#### Scenario: A client sends multiple ranges
- **WHEN** Range requests multiple disjoint sections or is malformed
- **THEN** the server returns a normal full 200 representation rather than partial or malformed multipart data

### Requirement: Media transfer has bounded buffering and cancellation

Media delivery SHALL stream with bounded buffering and backpressure rather than read whole files. Obsolete transfers SHALL cancel through the Hub to the child within a bounded period, without waiting for Git or blocking independent live/control requests.

#### Scenario: Begin streaming without whole-file buffering
- **WHEN** media delivery starts at the child, Hub, or browser application layer
- **THEN** none reads or buffers the whole file before delivery; buffering stays bounded independently of file length and slow consumers apply backpressure
- **AND** media traffic MUST NOT require Git completion or block independent live-update/control requests behind application buffering

#### Scenario: Cancel every obsolete transfer
- **WHEN** the active clip is replaced or closed, a request is abandoned, or the workspace is left
- **THEN** cancellation reaches through the Hub to the child and releases obsolete transfers within a bounded period

#### Scenario: A large video is playing
- **WHEN** a client reads only an initial range of a large video
- **THEN** application buffering is independent of total file size
- **AND** chat/file updates and an ordinary control request can still make progress

#### Scenario: A clip is closed during a stalled transfer
- **WHEN** the user closes the player while its response is still transferring
- **THEN** the browser abandons the response and cancellation releases the corresponding Hub/child delivery

### Requirement: Media requests are bound to detected file revisions
Each new request SHALL validate the selected epoch/revision and current opened-file metadata before delivering bytes. A known stale revision SHALL return 409 with no-store and no media body. A detected write or replacement SHALL invalidate pending delivery for the older revision. The system MUST NOT silently serve a newer revision under an older revision URL or claim immutable historical playback for files being written in place.

#### Scenario: A seek follows a detected overwrite
- **WHEN** a file is rewritten and the old player requests another range of the prior revision
- **THEN** the old request receives a stale-revision refusal rather than bytes from the new file

#### Scenario: An old response arrives after another clip was chosen
- **WHEN** delivery for clip A settles after the user chose clip B
- **THEN** it cannot replace B's source, metadata, or playback state

#### Scenario: The session child restarts
- **WHEN** a request retains an epoch/revision from before the child restart
- **THEN** it is not treated as the current representation merely because the path or revision counter matches
