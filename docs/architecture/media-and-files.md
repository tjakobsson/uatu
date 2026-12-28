# Media delivery, playback and Files presentation

## Media response-writing boundary

`server/media-http-boundary.ts` places a narrow Node HTTP/HTTPS response writer
at the child and Hub listener boundaries for GET/HEAD media only. It dispatches
the same product route/authentication code, preserves the advertised byte/range
headers, awaits write/drain backpressure, and cancels/destroys interrupted bodies.
This avoids Bun 1.4.4's generic-stream length/error framing behavior without
buffering clips or introducing another browser-facing origin/port.

Other HTTP requests, early-flushed live streams, and WebSocket upgrades retain
the private loopback Bun listener and its literal HTMLBundle assembly. Public
URL/TLS and peer context are restored using private connection correlation;
untrusted forwarding headers grant no authority. The listener facade retains
readiness, request-IP, upgrade, and graceful/forced shutdown semantics. Production,
E2E, and compiled servers use this same boundary. Media remains an internal
child-proxied protocol classified in `api/exclusions.yaml`, not a public Hub API.

## The HTML view (token route)

Rendered HTML (`add-html-view-and-agent-render` D1–D4) is not rendered by
Uatu: `render-dispatch` answers `{kind: "html", view: "rendered", frameUrl}`
for an `html` document (`.html`/`.htm`; `.svg` stays binary), and
`preview/html-frame.ts` points an `iframe sandbox="allow-scripts"` at that URL.
Source and Diff stay on the code path. Uatu's embedding page (`src/index.html`)
sets `frame-src 'self'` so neither Preview nor the agent's render frame can
navigate to another origin, even by script or with external resources allowed.
This parent policy does not apply to a page opened separately in a new tab.

- **Route.** `/html-view/<token>/<mode>/<root>/<path>` under the session's base
  path (`server/html-view.ts`, mounted in `routes.ts` as `p("/html-view/*")`).
  It accepts GET and HEAD only (405 otherwise) and resolves `<path>` with the
  shared `resolveStaticFileRequest` policy (deny, ignore, realpath
  containment) against the one root at index `<root>`. Relative URLs keep the
  token and mode segments, so a page's assets inherit both. Index lookups and
  wrapper base URLs use the watched `documentPath`, not the real path used
  for file bytes, so a symlinked root keeps its name. The bridge script
  and the render wrapper sit under the same token path. When a wrapper
  opens with a fragment, the bridge resolves it against the destination's
  sanitized IDs before announcing `ready`. It replaces just the fragment,
  leaving relative assets based at the file's folder.
- **Tokens.** `server/html-view-tokens.ts`: 32 random bytes per view (a frame,
  a new tab, a render page), bound to one root and one mode, in memory only.
  Each accepted request slides the expiry to one hour idle; at 256 entries,
  minting evicts the token idle longest; a wrong-root or wrong-mode
  presentation (a page, the bridge script or the render wrapper) is refused
  without sliding, so a page cannot reach a looser mode through its own token
  and every mode change mints a new one. `POST /api/html-view/tokens {id, mode?}` mints one for an indexed
  document; it is authenticated and same-origin like other browser mutations.
  A request without a valid token (refused, expired, or a malformed view
  path) answers 404, and a navigation gets the "This link expired" page;
  both come from `session-contract/html-view-refusal.ts`, which the Hub also
  answers with (below). The cross-origin frame cannot detect a refusal, so the client never
  reuses a URL: a payload's own `frameUrl` (mode `w`) is used once, and every
  other mount mints afresh.
- **Modes.** Every response carries `sandbox allow-scripts` in its CSP, so the
  page keeps an opaque origin wherever its URL is opened, plus `nosniff`,
  `no-referrer`, `no-cache` and `Access-Control-Allow-Origin: *` (so the opaque
  origin's CORS-mode requests, such as `fetch` and module scripts, can read
  its own files). `w` limits network sources in `default-src` to the token
  path. Each token source lists both HTTP and HTTPS explicitly because WebKit
  rejects scheme-less fetch sources in an opaque sandbox. `x` allows any
  origin; `wn` and `xn` add
  `script-src 'nonce-…'`, so only the bridge tag runs, and limit
  `frame-src`, `child-src` and `object-src` to the token path (with
  `worker-src 'none'`): a nested document inherits the sandbox's
  `allow-scripts`, so with scripts off it may come only from the token path,
  whose responses carry the same mode's CSP, even when `xn` admits external
  images and styles. The token-path source
  names the host the browser used: behind the Hub, from the Hub-set
  `x-uatu-hub-public-host` header (`session-contract/headers.ts`), which a
  caller cannot supply. The client chooses the mode from the per-file,
  per-device switches in `preview/html-view-prefs.ts` for HTML. Agent
  wrappers for Markdown, AsciiDoc and SVG always enforce `wn` on the server,
  even when a link keeps an HTML page's token and mode in the wrapper URL.
  The network restriction covers requests governed by CSP. In Chromium and
  WebKit it does not cover WebRTC: an HTML page script can send workspace
  data outside the frame in Preview or `render_open` even in `w` mode.
  **Disable scripts** prevents the page from using that channel.
- **Bridge injection.** For HTML responses `server/html-view-bridge.ts`
  splices `data-uatu-lines` into start tags (`render/html-lines.ts`) and adds a
  `<script nonce>` tag for `<token-path>__uatu/bridge.js`, the bundled
  `src/preview/frame-bridge/` script, leaving every other byte unchanged.
  The same splice takes out authored referrer policies, in every mode: each
  `referrerpolicy` attribute (duplicates too) is removed and a
  `<meta name="referrer">` gets `content="no-referrer"`, so markup cannot lift
  the route's `no-referrer` and send the token URL to a third party (a page
  script can still set one at runtime, the accepted scripts-on risk). An
  `<iframe srcdoc>` document sends the parent's token URL as its referrer, so
  its decoded markup gets the same neutralization, recursively, and is
  re-encoded into a double-quoted value (characters past latin1 as character
  references); it gets no line attributes and no bridge, a srcdoc with no
  policy keeps its bytes, and one nested past eight levels becomes empty. A
  page that is not valid UTF-8 is read as latin1 (one code unit per byte) and
  written back the same way, and served as `text/html` without a charset, so
  its own declaration (`<meta charset=windows-1252>`, say) decides how it
  decodes. The
  bridge talks to the host page over origin-checked, schema-validated
  `postMessage`: selections (and `clear-selection`, sent only to the bound
  load, once a selection's quote is taken, naming the id the frame gave
  that selection, so a selection made since is kept) and the element picker's marked set (each element
  naming the workspace path of the page now in the frame, which a followed
  link may have changed), the element picker itself, which keeps its set of
  at most 10 elements inside the frame and reports all of it on every change
  (`marks`; `picker-clear` empties it, and the host adds it only on the
  user's confirmation), scroll capture and restore across file-edit reloads, CSP
  violation reports (the blocked-resources notice), and the workspace files
  each load fetched from its own token path (resource timing entries, reported
  with the page's own path, once per load even when it fetched nothing). The
  channel is bound to one document load (`frame-bridge/host.ts`): each bridge
  announces a random load id in `ready` and obeys only commands carrying it,
  the host sends only to the load whose `ready` came last and counts a
  reply only from the load its request went to, and between documents
  commands wait. Every document with the bridge brings one `ready` and one
  frame `load` event, in either order. A `load` event names no document, so
  a load left over from a page without the bridge cannot be told from the
  next page's own load by counting: when a `load` is still unpaired after
  1 s, the host sends a `probe` (carrying no particular load id) that
  whichever document the frame shows by then answers with `present` under
  its load id if it has the bridge, which binds the channel and drops the
  stale count. Only a probe unanswered for 0.5 s is a document without the
  bridge (the page's script took the frame outside the workspace), which
  retires the channel: waiting and pending commands fail, and later ones
  fail at once until a bridge says `ready` again. A document
  restored from the back/forward cache says `restored` instead: it binds the
  channel like `ready` but pairs with no `load` (a restore fires none), and
  clears the unpaired counts of the documents it replaced. A
  change to one of those files, or to a page a link inside the frame led to,
  reloads the page now in the frame in place, like an edit of the page itself
  (`preview/html-frame.ts`). The frame keeps a shallow copy of the watched
  root's index rows at load start. Each newly reported asset is compared
  against that baseline, so a save between the fetch and the first report
  also triggers a refresh. Leaving a document cancels any pending asset
  reload for it, not a pending change to the user's switches. An asset reload
  cannot navigate while an unmatched frame load leaves the bridge unbound,
  even if the old document's `unload` was lost. While a followed link shows
  another page, the
  header names it ("Showing <path> · Back"; Back reopens the opened file at
  its top in the same modes), "Open in new tab" opens it, and
  `currentHtmlFramePage()` gives review mode and the agent-viewing badge the
  page shown. A link that leaves the workspace retires the channel, and the
  notice then reads "Showing a page outside the workspace · Back": no
  workspace file is shown (`htmlFrameOutsideWorkspace()`, which
  `shownPath()` checks before anything else), so the badge and review mode
  stop naming the page it left or the opened file, and "Open in new tab"
  hides.
  `currentHtmlFrameBridge()` is null there and frame listeners hear
  `onPageLoad`, so the picker and "Add to chat" end and the picker toggle
  hides until Back. The
  bridge's find message (Ctrl/⌘+F inside the page) counts only while the
  frame has the keyboard in a focused window, since the page's own scripts
  can forge it. Only loads the host started restore the kept scroll, so a
  linked page starts at its top. Only the current `pendingMint` may navigate,
  and only while the switches still show the modes it was minted in, so a
  slow reload cannot bring back a mode the user turned off.
- **Hub forwarding.** The frame sends no Hub cookie, so
  `classifySessionPath` (`session-contract/paths.ts`) names the
  `/s/<id>/html-view/` prefix `html-view` for GET/HEAD and the Hub forwards it
  ahead of its login gate and CSRF check; any other method is 405 at the Hub.
  A stopped or unknown workspace, or a non-canonical spelling of a slug
  (`%6Dyproject`, which would reach the session outside its base prefix),
  gets the session's own answer to a request without a valid token, built by the same `htmlViewRefusal` and streamed
  through the proxy's relay (`framedAsProxied`), so status, body, headers
  and framing match and an anonymous caller cannot tell which workspaces
  exist or run. The proxy leaves these
  HTML bodies untransformed. The exception is recorded in
  `api/exclusions.yaml` (`workspace-html-view`).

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
