# Media delivery, playback and Files presentation

## Media response-writing boundary

`server/media-http-boundary.ts` places a narrow Node HTTP/HTTPS response writer
at the child and Hub listener boundaries for GET/HEAD media only. It dispatches
the same product route/authentication code, preserves the advertised byte/range
headers, awaits write/drain backpressure, and cancels/destroys interrupted bodies.
This avoids Bun 1.4.4's generic-stream length/error framing behavior without
buffering clips or introducing another browser-facing origin/port.

Other HTTP requests, early-flushed live streams, and WebSocket upgrades retain
the private loopback Bun listener and its literal HTMLBundle assembly. An
upgrade's connection moves through four phases, whose per-event rules are
tabled beside its upgrade handler (the framing parsers are in
`server/upgrade-framing.ts`): connecting, pending (the request, headers only,
is written), then accepted on a final 101 or refused on any other final answer.
Informational answers (Bun sends 100 Continue for an `Expect`) are relayed as
they are. What the browser sends after its handshake is held until the final
answer, forwarded in order after a 101 and discarded on refusal; on a 101 the
held client bytes (a bounded queue of at most 64 KiB) and then any held EOF are
forwarded to Bun, the 101 and what followed it are written to the client with
backpressure, and the tunnel starts only once that write has completed locally
(its callback, which means the bytes were handed to the operating system, not
that the client received them; in the backpressure wait's
`writeHandoffThenTunnel`, which owns both sockets' flow control, and only if
the relay has not retired meanwhile and neither socket is destroyed), the
private side staying paused until then; on the tunnel, Bun's end of its side
ends the tunnel once the relay reads it, as Bun's half-close did before the
boundary: what Bun sent before is already queued for the client, so the public
side starts retiring at once and the private side is destroyed, without waiting
for writes Bun no longer reads, and client bytes not forwarded by then are not
delivered (the relay reads that end only after what precedes it, which
backpressure toward the client can delay, so client bytes forwarded meanwhile
may still reach Bun after it ended its side); when Bun closes its side, the
writes queued for the client still complete locally first; clients may not send
data before a 101, so input that would take the hold past 64 KiB, including
bytes sent with the handshake, closes the connection. The browser's EOF follows
everything Bun receives: it is passed on once the request is written if nothing
is held, after the held bytes on a 101, and after a refusal without waiting for
the answer to end, so it still ends a refused answer that streams. A refused
upgrade is relayed with its well-formed `Connection` field replaced by
`Connection: close` (only header lines, never the status line; malformed lines,
judged by the same rule as framing, and a Connection field with a malformed
continuation pass through unchanged; a malformed status line, even one
beginning like a 101, is relayed as a close-delimited refusal and never opens a
tunnel), and the boundary finds the answer's end from its framing: none for
HEAD, 204 and 304, a single Content-Length of at most 15 significant digits,
the last chunk and trailers of a chunked body (CRLF line ends, chunk sizes of
at most 13 significant hex digits, `;`-introduced extensions), or else, and
whenever that framing is broken, Bun ending its side (its EOF, without waiting
for writes toward Bun to drain; an EOF before a framed answer's end ends that
answer early, with only the bytes received relayed) or closing. An answer
header block that would grow past 64 KiB closes both connections before more of
it is kept; one the application leaves unfinished (no CRLF CRLF, such as bare
LF line ends) when it ends its side (its EOF), closes or its connection fails
is relayed as it came before the client side is retired; framing values are
trimmed of spaces and tabs only, and a transfer-coding list frames the body
only if every element is a plain token and only the last is `chunked`, and a
`Content-Length` beside it is still validated; malformed framing (a folded or
malformed header line, a bare CR or LF, an invalid framing value, a field
value, continuation line or reason phrase with a byte other than visible
characters, obs-text, spaces and tabs, judged by one byte rule everywhere)
breaks the framing, even of a HEAD, 204 or 304 answer. At the answer's end it
destroys the private connection at once and ends the public one; once its
writes toward the client have completed locally (handed to the operating
system), the public one lingers, reading and discarding client input until the
client ends it or for at most 2 s (RFC 9112 9.6), and is then destroyed, even
if the client keeps its side open. Some failures abort instead, destroying the
public connection at once with no drain or linger (and the private one with
it): held input or an answer head past 64 KiB, a public socket error (for the
boundary's own 400, also an error on the request stream carrying the declared
body), and a Host that forms no URL (a request that also declares a body gets
the 400 instead); an abort takes precedence over a refused answer still being
relayed, drained or lingering, and once retiring has started or the public
socket is destroyed, the relay processes nothing more of the application's
answer, a late 101, an unfinished head or more of a refusal's body included
(one function, `stopAnswerProcessing`, removes whichever reader is attached,
and each reader, like the hold of client input, also ignores a read already
dispatched to it, through one check, `relayIsLive`), and writes (and counts)
nothing more toward the client. Retiring connections count the client input
they read from the public socket and discard, while draining or lingering, in
`media.upgrade_discarded_bytes_total`; the body of an upgrade request the
boundary answers 400 is not counted, because node:http hands it to the request
stream, which the boundary resumes, discarding what is delivered (once the
400's write side has ended, Bun may stop delivering the rest). Graceful stop
destroys lingering connections rather than waiting, and one still draining when
stop starts is destroyed once drained. A failing private connection (from its
error, not its later close), an application closing an accepted tunnel, and the
boundary's own 400 retire the public one through the same path (one function,
`createUpgradeClientRetirement`, with the states open, draining, lingering and
destroyed, and the `media.upgrade_retiring` gauge), while accepted tunnels keep
their protocol and application close semantics; so what is queued still drains,
and from then on client input is discarded rather than held. Chunk extensions
(`;` and a token name, optionally `=` and a token or quoted value, with spaces
or tabs around `;` and `=` but never at the line's end) and trailer lines
(well-formed field lines) are checked byte by byte without being stored, so
they may be of any length. Once retiring starts, a client EOF is neither held
nor forwarded. Writes to the client honour backpressure. The
`media.upgrade_backpressure_active` gauge counts upgrades whose private side
the boundary itself has paused for a write toward the client: an informational
or refused answer until the client drains, and every 101 handoff until its
write has completed, the handoff taking over any drain wait an informational
answer left (one owner at a time, in `createClientBackpressureWait`);
established tunnels use plain pipe backpressure and are not counted. The
forwarded request still asks Bun to close, but some supported Bun versions
ignore `Connection: Upgrade, close`. A refused connection is never reused,
because a browser that reuses it (WebKit does) would otherwise send its next
request into the refused upgrade's tunnel and get the upgrade's answer. This
holds for every `Upgrade` protocol; Bun accepts only WebSocket, so the others
are always refused. An upgrade request that declares a body (any
`Transfer-Encoding`, more than one `Content-Length` even if all are zero, or a
`Content-Length` that is not zero, however spelled, with only spaces and tabs
trimmed around it) gets a 400 from the boundary (the public HTTP parser already
answers a non-numeric `Content-Length` with its own 400 and `Connection:
close`, and closes): browsers cannot send one (a WebSocket handshake is a
bodyless GET, and `fetch` forbids the `Upgrade` header), and Bun's node:http
hands that body over on a stream the relay does not carry. An upgrade whose
Host forms no URL is closed before any private connection opens. The
`media.upgrade_held_bytes`, `media.upgrade_held_ends` and
`media.upgrade_answer_head_bytes` gauges show what upgrades awaiting their
answer hold (held client input is released at the answer, as soon as retiring
starts, or at an abort, at once), and `media.upgrade_answer_bytes_total` counts
the answer bytes relayed to clients (informational answers, the final answer's
head and a refusal's body; never a tunnel's bytes, in whichever read they
arrive); the Hub and the session pass their metrics registries, so these and
the boundary's other gauges are recorded. Public
URL/TLS and peer context are restored using private connection correlation;
untrusted forwarding headers grant no authority. The listener facade retains
readiness, request-IP, upgrade, and graceful/forced shutdown semantics. Production,
E2E, and compiled servers use this same boundary. Media remains an internal
child-proxied protocol classified in `api/exclusions.yaml`, not a public Hub API.

## Files presentation and ignored visibility

`media/controller.ts` owns the page's one native audio/video source, source and
Play generations, captured audition order, loop choice, and explicit revision
notice. `media/preview.ts` presents paused destinations without replacing a
different audition; `media/dock.ts` renders persistent controls using that same
element. Preview cleanup parks the element before document, commit, or empty
content replaces its host. Close releases the source and cannot be undone by
subscriber rendering. The pagehide owner also ends auditions before a cached
page can return, so foreground/pageshow recovery cannot restore playback.
New epochs or file revisions release obsolete delivery
and require explicit Reload at zero, paused. Media remains excluded from startup
defaults and automatic Follow nomination while being valid manual/direct/saved/
history preview destinations.

`sidebar/media-browsing.ts` owns runtime-only All types/Audio/Video filtering and
explicit audition actions. Recent provides separate Play buttons; Pierre's public
context menu provides Play/Open preview without interactive decorations. A row
Play captures eligible media identities in view order, disables Follow, and calls
native Play within the gesture without changing preview history or touch tabs.
Later filtering and writes do not reorder that session; missing/nonpermitted
entries are skipped and end-of-clip never advances automatically.

`media/layout.ts` publishes measured dock geometry to existing viewport owners.
Touch content reserves the player above the tabs, with keyboard and safe-area
space accounted separately; desktop, Chat, and Terminal retain their own sizing
and PTY lifetimes. Video expansion reparents one element, preserving position.
Actual PCM WAV/H.264 playback is automated in Chromium/WebKit; physical Safari
and installed-PWA acceptance is recorded separately rather than inferred.

`sidebar/recent-model.ts` builds one disk-write-ordered projection from the
indexed snapshot, then removes/reinserts affected patch entries with stable
path/root ties. `recent-view.ts` mounts only a viewport-sized window. It defers
structural changes during pointer/touch activation and restores a surviving
scroll anchor and file-keyed focus. A visible-row ticker updates ages without
fetching file or Git data. All/Changed continue to use the one Pierre tree;
Recent hides that presentation without replacing its instance or expansion.
The metadata query is shared across views and uses Pierre's public search API
in the hierarchy. The header counts eligible files, independently of expansion
or mounted rows.

Exposure policy and browsing visibility are separate. The shared inventory
retains permitted Gitignored files; `gitIgnoreStatus` is independent metadata,
and unknown classification stays visible without a clean/ignored assertion.
Each client holds `showIgnored` in `appState`, owned by
`shell/ignored-visibility.ts`, and persists it as personal workspace state.
Boot resolves saved visibility before the server's legacy initial default.
Changing visibility replaces only the document topic's context and protects
selection from old Follow nominations in its baseline. Direct authenticated
delivery still enforces exposure policy regardless of row visibility.

Built-in exposure exclusions are only VS Code's `files.exclude` defaults
(`ignore/exposure.ts`); everything else is excluded only by an explicit
`.uatu.json` `ignore.exclude`. Discovery, observation, index membership, and
delivery share that policy; a client visibility toggle does not rebuild
watchers. Folders Git ignores as a whole come from one `git ls-files
--others --ignored --directory` call per root (`server/git-ignore.ts`) and
become `FolderEntry` rows that discovery does not read (`server/ignored-folders.ts`).
`POST /api/index/folder` lists one level into the shared index, which every
client receives as an ordinary patch. The native watcher still reports writes
inside unlisted levels; `FileIndex` keeps the newest 2,000 per root (pinned
when a client requests them) and publishes everything inside ignored folders
on its own 1 s / 5 s lane in patches of up to 1,024 entries, classified and
never followed. The watcher queues those paths behind ordinary ones. A
`.gitignore` edit rebuilds a root only when the set of whole-ignored folders
changes.
