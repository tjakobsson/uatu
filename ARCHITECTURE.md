# Architecture

This document is the codebase-orientation guide for **uatu** (a.k.a. UatuCode). It's written for a new contributor — human or AI — who wants to know what the moving parts are, where to look for each one, and how a request or state change flows through the system.

For the user-facing pitch (features, install, usage), see [README.md](./README.md). For terse navigation cues during a Claude Code session, see [CLAUDE.md](./CLAUDE.md). Longer area detail lives in [docs/architecture/](./docs/architecture/), and each `src/` folder has a `README.md` describing its modules.

## What uatu is

`uatu` is a Bun-served Progressive Web App that watches a directory of docs and source, previews Markdown and AsciiDoc with Mermaid diagrams, surfaces the repository's change context (changed files, diffs, git log), and (where supported) hosts an embedded terminal in the same browser tab. It runs as a hub (`uatu hub`) on a machine you own: a login-gated daemon that runs one loopback-only session child per workspace and is the only server a browser talks to. There is no cloud component. It ships as a single Bun-compiled binary or runs from source.

## The 30-second map

```mermaid
flowchart LR
  SPA["browser SPA<br/>(src/app.ts → shell/preview/sidebar)"]
  Hub["uatu hub<br/>(src/hub/: auth, proxy, live broker)"]
  Child["session child<br/>(src/cli.ts serve, one per workspace)"]
  Session["WatchSession<br/>(src/server/watch-session.ts)"]
  WS["recursive file observer<br/>Chokidar fallback"]
  Term["terminal<br/>(WebSocket ↔ PTY)"]
  FS[("docs tree<br/>on disk")]
  Term_PTY[("user's shell<br/>(real PTY)")]

  Hub -- spawns + supervises --> Child
  SPA <-- "HTTP + WebSocket under /s/id/" --> Hub
  SPA <-- "one live SSE stream: /api/hub/live" --> Hub
  Hub <-- "HTTP, WebSocket, internal SSE (loopback)" --> Child
  Child --- Session
  Child --- Term
  FS -- mtime, contents --> WS
  WS -- file events --> Session
  Term <-- spawn/io --> Term_PTY
```

The boundaries to keep in mind:

- **The hub between browser and session child.** Browsers only talk to the hub. It authenticates them, then reverse-proxies HTTP and WebSockets under `/s/<id>/` to that workspace's loopback child and brokers the child's token (see [Base paths and the hub](#base-paths-and-the-hub)).
- **HTTP between the SPA and its session child.** Under the session's base path, `/api/state` supplies the initial snapshot, `/api/document` and `/api/document/diff` render one path, and `/api/search` sweeps content. `/api/document/facts` supplies Git provenance independently of document rendering. `/api/repositories/commit` lists one logged commit's changed files, read only when its page is shown. Scope and compare target travel as validated request context and never change another client's preferences.
- **One live stream per page.** Pushed updates (document state, chat inventory, conversation events, other workspaces' activity) reach a page over a single `GET /api/hub/live` SSE connection to the hub. The child's own SSE routes are the internal hub↔child protocol (see [Live delivery](#live-delivery)).
- **Per-client watch context.** The Change Overview measures against `base` (merge-base reviewer view) or `last-commit` (`HEAD` working view). `src/shared/watch-context.ts` serializes the client's scope and compare target, and `server/watch-session.ts` selects the corresponding roots and cached repository snapshot independently for each request and each document subscription. Two clients can therefore browse different scopes and comparison lenses through the same child process.
- **Event-fed file indexing.** `server/file-observer.ts` uses native recursive directory subscriptions and a bounded discovery walk, with Chokidar for polling or unsupported platforms. `server/file-index.ts` applies path-specific changes and publishes bounded batches through `WatchSession`; normal edits never trigger a full document scan.
- **WebSocket between SPA and terminal subsystem.** Authenticated by a cookie set on `POST /api/auth`; multiplexed across multiple PTY panes by `terminal/server.ts`.
- **A single Bun binary.** No node, no separate frontend bundler. The same binary runs the hub and every session child, and each child's `Bun.serve` serves the SPA and its API.

## Web Push delivery

Notifications travel from each workspace to Web Push through the hub, independently of the page's live stream, and wait while the user is looking at Uatu. See [docs/architecture/web-push.md](./docs/architecture/web-push.md).

## Desktop layout by width

What a desktop window has room for (the sidebar as a column or a drawer, Chat beside or over Preview) is decided without overwriting a stored choice. See [docs/architecture/desktop-layout.md](./docs/architecture/desktop-layout.md).

## Desktop viewport on tablets

`shell/desktop-viewport.ts` owns the desktop work area's visible rectangle and safe-area overlap. See [docs/architecture/desktop-viewport.md](./docs/architecture/desktop-viewport.md).

## Touch layout: insets, screen edges and the split

Touch mode lays out from what the platform reports (insets, screen edges, the visible viewport), never from a device name, and can split Preview beside another tab. See [docs/architecture/touch-layout.md](./docs/architecture/touch-layout.md).

## Folder tour

`src/` is organized by feature. Three entrypoint files live at the root; everything else is in a folder named after its concern.

- `src/app.ts` is the SPA entry: DOM queries, init calls, top-level boot.
- `src/cli.ts` is the CLI entry. It dispatches `uatu hub`, and hosts the session child the hub spawns (internal `serve`): port probing, Bun.serve assembly, watchdog spawn, signal handling.
- `src/styles.d.ts` holds CSS module type declarations.
- `src/index.html`, `src/styles.css` and `src/assets/` are the HTML shell, CSS and bundled assets (logo, PWA icons + manifest, and the bundled Hack Nerd Font Mono, `assets/fonts/HackNerdFontMono-Regular.woff2`, the default face for *every* monospace surface in the app, served at `/assets/fonts/` with siblings for the upstream license texts, and surfaced via the shared `--mono-font-family` CSS variable on `:root`).
- The browser UI is `src/shell/`, `src/preview/`, `src/sidebar/`, `src/chat/`, `src/terminal/`, `src/find/`, `src/media/` and `src/zoom/`.
- The session child is `src/server/`, `src/document/`, `src/render/`, `src/ignore/` and `src/cli/`.
- The hub is `src/hub/`, and `src/session-contract/` is its private agreement with a session.
- `src/watchdog/`, `src/debug/`, `src/pwa/` and `src/shared/` support them.

[CLAUDE.md](./CLAUDE.md) says in one line what each folder owns, and each folder's `README.md` describes its rules and main modules. Those lists are not complete: list the folder for the rest.

Unit tests are colocated with their subjects (`foo.ts` and `foo.test.ts` sit in the same folder). E2E tests live in `tests/e2e/` under feature-named files (`mermaid.e2e.ts`, `sidebar.e2e.ts`, `document-tree.e2e.ts`, etc.); the Playwright `webServer` is `tests/e2e/server.ts`, not in `src/`.

### Outside `src/`: the desktop client

`desktop/macos/` holds **UatuCode Desktop**, a SwiftUI app whose windows are
pure hub clients: the app bundles no `uatu` binary, spawns no processes, and
supervises nothing. Each configured hub (`HubRoster.swift` — which may be
`http://localhost:<port>` for a hub the user runs on the same Mac) is
authenticated natively (`HubAPI.swift`): a JSON login yields a session id
held only in the Keychain, native API calls present it as `Authorization:
Bearer`, and the id is written into the WebView's cookie store as the
hub session cookie before navigation so web and native surfaces share one
server-side session. A 401 means the session is dead at the hub (expired or
revoked — revocation is server-side); the app silently re-logs-in once with
the Keychain password, then prompts. A sign-out observed in a web view
discards the hub's Keychain secrets. Sessions belong to hubs, so closing a
tab or quitting the app never stops anything.

The WebView is a `WKWebView` (`WebViewHost.swift`), not SwiftUI's `WebPage`:
`WebPage` has no `createWebViewWith` equivalent, so `window.open()` — how
xterm.js activates OSC 8 terminal hyperlinks — and `target="_blank"` anchors
would be silently dropped. The host's `WKUIDelegate` catches them and routes
the URL, and the window exposes Back/Forward (`⌘[`/`⌘]`, toolbar) over the
SPA's pushState history.

External `http(s)` links open by default in the **split browser**
(`BrowserSplit.swift` + `BrowserSplitView.swift`): a per-window resizable
right-hand pane with its own custom tab strip (native macOS tabs are
window-level and can't nest in a pane), per-tab back/forward/reload, an
editable address bar (URL or DuckDuckGo search), and an eject-to-browser
button. Tabs share a persistent `WKWebsiteDataStore` (logins survive
relaunch; open tabs don't). `⌘`-click, non-`http(s)` schemes, or the
"Open External Links in System Browser" menu toggle route to the system
instead (`ExternalLinkRouter`). Toggle the pane with `⌘⇧B`; `⌘W` closes the
focused browser tab, falling back to the window when the split lacks focus.

Nothing else crosses the boundary — the browser remains a first-class client,
and the desktop app rides the same release train (see
`.github/workflows/release.yml`, jobs `desktop-macos`/`update-tap`).

## Base paths and the hub

A session child is relocatable under a path prefix, and the hub (`uatu hub`, `src/hub/`) is the only server a browser talks to: it authenticates, reverse-proxies `/s/<id>/` to one loopback child per workspace, and owns Git worktrees. The session contract, worktrees and the workspace switcher are described in [docs/architecture/hub.md](./docs/architecture/hub.md).

## Live delivery

A page gets pushed updates over exactly one long-lived connection, `GET /api/hub/live`, and the hub fans out its upstream subscriptions to the session children. The stream, its topics, cursors and recovery are described in [docs/architecture/live-delivery.md](./docs/architecture/live-delivery.md).

## Request lifecycle

### Media delivery and Files presentation

Media responses pass through a narrow response writer (`server/media-http-boundary.ts`), one page-local controller owns audio and video playback, and browsing visibility in Files is separate from exposure policy. See [docs/architecture/media-and-files.md](./docs/architecture/media-and-files.md).

A representative path: the SPA needs the rendered HTML for `guides/setup.md`.

```mermaid
sequenceDiagram
  participant Browser
  participant Routes as server/routes.ts
  participant Dispatch as server/render-dispatch.ts
  participant Render as render/markdown.ts
  Browser->>Routes: GET /api/document?id=guides/setup.md&view=rendered
  Routes->>Dispatch: renderDocument(roots, id, { view })
  Dispatch->>Dispatch: locate file in document index
  Dispatch->>Render: micromark + GFM + frontmatter + Mermaid markers
  Render-->>Dispatch: sanitized HTML string
  Dispatch-->>Routes: { id, title, html, kind: "markdown", ... }
  Routes-->>Browser: 200 JSON
  Note over Browser: preview/mount.ts<br/>writes html to #preview
```

Failure paths:

- File no longer resolves to a readable file (the id is not indexed, or the read fails with `ENOENT`, `ENOTDIR`, `EISDIR`, `ELOOP` or `ENAMETOOLONG`) → Routes returns 404 `{ error: "document not found" }`, unlogged → `preview/mount.ts` shows the "may have been removed or excluded" notice without retrying. The `document` topic re-fetches when the file comes back.
- File cannot be read (`EACCES`, `EPERM`) → Routes returns 403 `{ error: "document not readable" }`, unlogged → `preview/mount.ts` shows the permission notice without retrying. A `chmod` is not reliably reported by the watcher, so the notice asks the user to select the file again, which makes one request.
- File is binary → Session throws `"document is binary"` → Routes returns 415 → `preview/binary.ts` or `preview/image.ts` renders the appropriate fallback (image for `.png` / `.jpg` / etc., a "not viewable" notice otherwise).
- Anything else (a renderer that throws, `EMFILE`, `ENFILE`, `EAGAIN`, `EBUSY`, `EIO`, an unrecognized error) → Routes returns 500 `{ error: "document render failed" }` and logs the document and cause (`documentErrorStatus` in `server/render-dispatch.ts`) → `preview/mount.ts` says the file couldn't be loaded and retries on its bounded schedule (`preview/load-retry.ts`). When the failed load is a reload of the render already on screen (tracked by `preview/presented-render.ts`), that render, its outline and its facts strip stay in place and a header chip says "This file couldn't be reloaded. Retrying…" while retries remain. A reload of a split on screen, or of the pane it fell back to, fetches the other view before mounting, so a failure of either request keeps what is on screen and retries. A split that fell back to one pane is tracked as a single-pane render, and a failed load in that split layout keeps it too. A split on screen covers both views in either orientation and either view alone (`rendersCover`), so a layout or view switch during the outage keeps it rather than blanking. Once the schedule is used up the chip stays with a Retry button that makes one new request, as selecting the file again would; the status region announces "Retry is available.", and the chip says "Retrying…" without the button while that request is in flight. The same request runs once on its own when the live stream reconnects after an interruption (`shell/events.ts`). Fragment scrolls after a load (cross-document links, history) run only when that load presented the document. A final 4xx (404 gone, 403 not readable, 415 not viewable) still replaces the render with its notice: the server has said the old content no longer stands.

On the client, `preview/load-retry.ts` classifies each failed load as a `DocumentLoadFailure`: no complete answer (`fetch()` threw, or an OK answer's body stream broke), any 5xx, and a 408 or 429 (a proxy's timeout or rate limit; `Retry-After` is not read) are transient and retried; every other 4xx, and an OK answer whose body does not parse as a document payload, is final. `classifyDocumentResponse` turns a status and body text (or `null` when the body read threw) into a failure; a non-JSON error body (a proxy's HTML page) or a non-OK body that broke mid-read yields no tag, so it is classified by status alone (`mount.ts` reads the body in its own `try` after `fetch()` resolves, so a 404 whose body breaks stays final). `documentFailureMessage` picks the notice; the permission text requires both the 403 and the `document not readable` tag (`DOCUMENT_NOT_READABLE_ERROR` in `shared/document-errors.ts`, imported by both `server/routes.ts` and `load-retry.ts` so the two sides cannot drift), so another 403 gets the generic "select it again" notice.

Pushed updates take a different path. The child emits state events on its internal `/api/events` route, and the hub fans them out to every subscribed page over `/api/hub/live` (see [Live delivery](#live-delivery)).

### Discovery, updates, and recovery

HTTP starts while discovery runs, the file observer and index apply path-specific changes, and Git collection is refreshed separately from documents. See [docs/architecture/discovery-and-updates.md](./docs/architecture/discovery-and-updates.md).

The route table that wires both of these requests is declared exactly once, in `src/server/routes.ts` via `buildRoutes({ mode: "prod" | "e2e", ... })`. Both `src/cli.ts` (production) and `tests/e2e/server.ts` (the Playwright harness) call it.

## State lifecycle

The SPA's source of truth is `appState`, a module-level mutable singleton in `src/shell/state.ts`. The `document` topic consumer in `src/shell/events.ts` is the only path that mutates `appState` from pushed events.

State is deliberately split into four lifetimes:

| Lifetime | Examples | Owner / storage |
|---|---|---|
| Child session | watched roots, file index, repository snapshots, live PTYs | `server/watch-session.ts` and `terminal/server.ts`; ends when the child stops |
| Client watch context | scope and compare target used by state, search, navigation, and diff requests and by the `document` topic's key | explicit URL/query context from `shell/watch-context.ts`; never mutates another client |
| Personal workspace state | selected document, Follow, preview mode, compare target, Files filter, last-active PTY id | Hub store keyed by authenticated user + stable workspace id in `hub/personal-state.ts`; local Hub uses identity `local` |
| Client presentation | sidebar and preview geometry, terminal dock/splits/pane attachments, transient visibility, the page session's project search (query and options, no results) and open folders (the last left ones also start a new tab) | base-path-namespaced browser local/session storage in `shell/presentation-storage.ts`; native macOS window/split geometry remains in `UserDefaults` |

Boot loads child state and personal state together. Explicit document or commit URLs win; otherwise semantic personal state resumes; child defaults are last. Semantic owner mutators PATCH fields through `shell/personal-state.ts`. Presentation state never enters the Hub store, and another browser restores semantics without inheriting this browser's dimensions or pane arrangement. A stale document or PTY reference is cleared independently after the current document index or terminal inventory proves it absent.

Every `appState` field has exactly one owning module: direct assignment (`appState.<field> = …`) is allowed only inside the owner, and every other module mutates through the owner's exported mutator (`setSelectedId()`, `setFilesPaneFilter()`, …). Mutators for persisted preferences own the localStorage write, so assignment and persistence can't drift apart. The contract is enforced by `src/shell/state-ownership.test.ts`, which scans `src/` for out-of-owner assignments.

| Field | Owner |
|---|---|
| `selectedId`, `previewMode` | `shell/selection.ts` |
| `followEnabled` | `shell/follow.ts` (the four follow-mode rules) |
| `roots`, `repositories`, `discovery`, `repositoryFreshness`, `unscopedFingerprint` | `shell/events.ts`; boot adopts a snapshot, live delivery applies ordered patches |
| `scope` | `shell/watch-context.ts` |
| `viewMode`, `wrap` | `preview/view-mode.ts` (`wrap` holds one choice for prose and one for code, null until made: prose then wraps and code does not, `wrapsNow`) |
| `viewLayout`, `splitRatio` | `preview/layout.ts` (`single` outside Both; the arrangement Both returns to is its own key, `uatu:split-layout`. Two columns fit by the width the panes get, without margins and an open outline; short of that, Both stacks and a side by side diff is unified while the stored choices stay. Side by side chosen there, where columns are narrow but possible, wins for Both: `uatu:split-narrow-columns`; an outline that would narrow such columns has no room beside them: a docked one closes into its button, one opened there lies over them) |
| `diffStyle` | `preview/diff.ts` |
| `panes` | `sidebar/panes.ts` (heights fitted by `allocatePaneHeights` in `sidebar/pane-stack.ts` into the DOM only, so the stored heights stay the user's, every expanded pane keeping its header, toolbar and `MIN_PANE_CONTENT_PX`, and the sidebar scrolling when those do not fit; a pane the user has not sized has no stored height: Change Overview then asks for its content, and Files, or Search with results, gets a comfortable height first (`comfortableMinimum`); Files, asked for by name (`revealPane`), gets the room until another pane is asked for or a divider is dragged, in the fit alone; Search without a query is its input only, `data-compact`; both resize gestures share one drag, `tradePaneHeight`, that moves only the two panes at the boundary and stores the heights the next fit maps back to the same layout (`requestsForFittedHeights`); touch mode is an accordion whose one expanded pane is its own per-device key, `uatu:touch-expanded-pane`, apart from the desktop collapsed flags and heights; hiding it opens the pane that was open before; the expanded pane keeps a few rows' height and the stack scrolls when the folded headers leave less) |
| `filesPaneFilter` | `sidebar/files-filter.ts` |
| `gitLogLimit` | `sidebar/git-log.ts` |
| `compareTarget` | `sidebar/change-overview.ts` (`adoptCompareTarget`) |

```mermaid
sequenceDiagram
  participant Watcher as file observer and index (server)
  participant SSE as src/shell/events.ts
  participant State as src/shell/state.ts (appState)
  participant Sidebar as src/sidebar/shell.ts (renderSidebar)
  participant Preview as src/preview/mount.ts (loadDocument)

  Watcher->>SSE: document patch (upserts, removals, revisions, changedId)
  SSE->>State: apply affected index entries
  SSE->>Sidebar: apply membership and selection changes
  Note over SSE: chooseSelectionForFileEvent (follow-mode)
  alt Follow on
    SSE->>State: appState.selectedId = changed file (Rule C)
    SSE->>Preview: loadDocument(newSelectedId)
  else Follow off, selection is the changed file
    SSE->>Preview: loadDocument(selectedId) — Rule D, reload in place
  else Follow off, selection unrelated to change
    Note over SSE: update affected entries, preserve selection
  end
```

The four authoritative rules of the `follow-mode` capability — defined in `openspec/specs/follow-mode/spec.md` — are the only paths that change `appState.followEnabled` or `appState.selectedId`:

- **Rule A** (user clicks a tree row): selection moves to that file; follow turns off. Guarded by `TreeView.duringProgrammaticUpdate` so library-fired callbacks during mount or `resetPaths` are not mistaken for user input.
- **Rule B** (user clicks the Follow toggle — in touch mode it sits beside **Search in files**, with the short label `Follow latest` where the whole one does not fit): `followEnabled` flips. Turning on jumps to the newest-mtime document in the current session (images are not candidates). Any other choice that turns Follow off makes the chip read `Follow paused` for five seconds (`setFollowEnabled`; boot passes `restore` and shows nothing).
- **Rule C** (file event + follow on): selection moves to the changed file when the preview can show it — a document, or an image it renders inline (`isFollowableFile` in `src/shared/types.ts`, used by the server's `changedId` nomination in `src/server/file-index.ts` and by the client). Other binaries are ignored. The exception is an image embedded in the document on screen: its change keeps the selection and the embedded image refreshes in place. The embedded images come from the document's rendered payload (`src/preview/embedded-images.ts`), never from the live preview DOM, so the exception holds in Rendered, Source, Diff, and split views; a document shown only as Source or Diff has its rendered payload looked up once per revision for this. What a document embeds is known only for its current revision; until then an image change is held, not guessed (`imageChangeOutcome` in `src/shell/follow-rules.ts` answers select, stay, or defer). `src/shell/image-follow.ts` holds that one decision and settles it when the lookup answers — embedded stays, otherwise, or if the lookup fails or goes unanswered for 10 s, the image is followed — but only while Follow is on and the selection, user activation, Follow switches, and the document's revision are unchanged; any newer file change cancels it. All three selection paths in `events.ts` (incremental patch, full frame, reconcile) apply it through one helper, `followableChange`.
- **Rule D** (file event + follow off): selection unchanged; if the changed file equals the current selection, the preview reloads in place; otherwise just the tree refreshes.

Images in the preview — an opened image or one embedded in a rendered document — that resolve to a watched file carry that file's change revision as a `?revision=` query (`documentRevisionKey`, applied by `src/preview/image-revision.ts` to an `<img>`'s `src`), updated in place on mount and on every applied state update. A browser reuses an already-decoded image for an unchanged URL whatever the cache headers say, so this is what makes a changed image show its new content without re-rendering the document around it; the static-file fallback matches on the path and ignores the query. A `<source>`'s `srcset` carries no revision, so a responsive image whose changed file only a `<source>` names is not refreshed live (the document-watch-index `srcset`/`<picture>` exclusion). An image Follow switched to is an ordinary destination afterwards: reload, workspace-root resume, and Back restore it (`boot.ts`, `history.ts` accept any `isFollowableFile`).

## Chat surface

The chat surface speaks one timeline model for every agent (`src/chat/types.ts`), and each agent's provider normalizes its own wire format into it below the seam (`src/chat/provider.ts`). The detail is split by area:

- [The chat surface](./docs/architecture/chat-surface.md): timeline item kinds, pending interactions, the composer and dock, history and scrolling.
- [Chat agents](./docs/architecture/chat-agents.md): session lifetime, subagents and background work, agent runtimes, Antigravity over ACP.
- [OpenCode generations](./docs/architecture/opencode-generations.md): the 1.x and 2.x stacks.
- [Agent accounts](./docs/architecture/agent-accounts.md): managing agent logins from the Hub.
- [Personal chat state](./docs/architecture/personal-chat-state.md): per-account chat preferences and worker dismissals.

## Terminal subsystem

The terminal panel is the only feature with a WebSocket transport.

```mermaid
flowchart LR
  Client["xterm.js client<br/>src/terminal/client.ts"]
  Cookie["POST /api/auth<br/>(returns Set-Cookie)"]
  Server["WebSocket server<br/>src/terminal/server.ts"]
  Auth["src/terminal/auth.ts<br/>cookie + origin check"]
  Backend["src/terminal/backend.ts<br/>(Bun PTY availability)"]
  PTY["src/terminal/pty.ts<br/>(spawned shell)"]
  Shell[("user's shell<br/>(zsh / bash / pwsh)")]

  Client -- POST /api/auth --> Cookie
  Client -- "POST /api/terminal/sessions" --> Server
  Client <-- "ws: /api/terminal?sessionId=…" --> Server
  Server --> Auth
  Server --> Backend
  Backend --> PTY
  PTY <-- spawn + stdio --> Shell
```

The panel UI (`src/terminal/panel.ts`) handles dock position, split, fullscreen, focus, page-lifecycle release/resume, and message routing across multiple PTY panes. Its size is fitted on every layout change to the room the work above or beside it leaves (`chatPanelComfortableHeight` in `src/chat/surface.ts`, and `previewUsefulHeight` for Preview) without touching the stored size; in a desktop window too short for the smallest terminal and `chatPanelMinimumHeight`, `resolveEffectiveDisplayMode` shows the terminal or the work whole, whichever the user last asked for. A terminal that covers the work registers the way back (`setWorkCover`), which the Chat controls and skip links take. Ctrl+Shift+Up (also ⇧⌘↑) is the one key that leaves a pane for the panel's controls; the shell gets the rest, apart from the app's own shortcuts and the Escape that closes a terminal dialog, sheet or drawer or leaves a chosen fullscreen or touch mode's Terminal tab. Hiding the panel returns focus and selection to where they were before the user went to the terminal. On Windows, `terminal/backend.ts` reports unavailable and the panel button is hidden — uatu doesn't degrade other features.

Auth is deliberately Host-relative: the origin gate compares the `Origin` header against the request's `Host` (hostname pinned to loopback names), and the auth cookie is named `uatu_term_<host-port>`, so port-mapped access (container publishes, SSH forwards) and multi-instance fleets work with zero configuration. The rationale — including which parts of this design would survive a hosted multi-tenant deployment and which are deliberate localhost scaffolding — is recorded in the `fix-terminal-auth-port-mapping` change's `design.md` (decision D4).

PTY lifetime follows tmux-detach semantics, but PTYs are server-owned resources rather than side effects of WebSocket upgrade. Authenticated `POST /api/terminal/sessions` creates a resource and returns its id. A WebSocket may only attach to an existing id; malformed, unknown, attached, and explicit-takeover cases remain distinct. Disconnecting detaches while the shell keeps running. Only confirmed pane close (close code 4001), inventory deletion, shell exit, or child shutdown terminates it.

After upgrade, the client opens xterm, fits it, and sends `attach-ready` with actual dimensions. Until then the server ignores input and does not transfer ownership. Each PTY feeds a bounded `@xterm/headless` model while attached or detached. At readiness the server resizes the PTY/model, serializes coherent normal/alternate-buffer state plus a small private-mode ledger, sends that reconstruction first, then forwards buffered and live output. This replaces arbitrary byte-tail replay and preserves raw-mode TUI state across fresh clients and different viewport sizes. Takeover is transactional: the previous holder receives 4410 only after the replacement is ready; an early failed claimant leaves it attached.

Sessions are managed tmux-style: `GET /api/terminal/sessions` lists every live PTY (attached/detached, age, dimensions, best-effort foreground-process label via a POSIX `ps` adapter), and `DELETE /api/terminal/sessions/<id>` kills one. The picker lists resources not already shown in the window and requires explicit attach, takeover, kill, or new-shell actions. Local pane ids/layout are separate from server PTY ids. The personal last-active id is highlighted but never auto-attached on a new client; actual pane attachments remain base-path-namespaced per-window presentation state.

App-defined WebSocket close codes: `4001` user-terminate (client→server: kill the PTY), `4409` sessionId in use (server→client: upgrade race lost), `4410` session taken (server→client: another window took this session over).

**Pane lifecycle on the client** (`terminal/client.ts`, `terminal/recovery.ts`, `terminal/lifecycle.ts`). A pane's presentation — visibility, pane records, layout, all workspace-scoped in browser storage — is separate from its transport, and the mount tells five things apart that a bare socket close conflates: page departure, a failed attach, the loss of an established connection, a confirmed shell exit, and an explicit user close. On `pagehide` (either `persisted` value) the panel *releases* every pane: a plain `1000` close the child processes at once, so the PTY is free for whichever document comes next — this one restored from the history cache, or a fresh one reading the same records — while nothing is persisted, because leaving a page is not hiding the terminal. The return (`pageshow`, or a foreground return on platforms that resume without one) *resumes* each released pane once; an ordinary background tab releases nothing. Attachment is decided by terminal reconstruction readiness, never by the browser socket's `open`: through the hub the browser side opens before the child has been asked, so a socket that opens and then closes is an attach failure, not an exit. Failures run one bounded recovery per restore, resume, connection loss, or user Retry — a five-second budget, delays from 100 ms doubling to a one-second cap, every inventory read and readiness wait bounded by what is left — reconciling against `GET /api/terminal/sessions`, which also answers the upgrade gate's origin question (the read asserts the page's address in `X-Uatu-Page-Origin`, since a same-origin GET carries no `Origin`): detached → ordinary attach again; occupied → keep waiting for the departing holder, then park on an explicit *Take over*; absent from a successful read, or an explicit exit frame → *Shell ended* with *New shell*; inventory unreadable or the socket silent → *Retry*; 401/403 → the paste-token form or the origin notice. Nothing automatic ever sends `takeover=1`: the mount's takeover flag is consumed by the attempt that uses it, and only the parked cards' actions re-arm it. Every socket callback, timer, inventory read and reconstruction callback carries the attach cycle's generation and is ignored once a teardown, hide, close, suspend, or takeover has advanced it. The pane keeps its last screen under a *Reconnecting…* note while it recovers; a retry's reconstruction resets the terminal before it paints. Restoration never takes keyboard focus.

**Hub bridge teardown** (`hub/proxy.ts`). The browser and child handshakes of a proxied terminal socket are independent, so the bridge can end from either side at any point. Ending is one idempotent step: whichever side closes first records the close, the other side is closed with the same (sendable) code so `4001` and `4410` keep their meaning across the hub, queued browser input is dropped, a child `open` arriving after the browser has left is closed again rather than becoming a holder, a failed browser upgrade releases the child connection it had started, and a browser that attaches after the child already refused is closed with the refusal instead of waiting on nothing. The bridge never creates, kills, or transfers a PTY; the child's own ownership rules do that, and the client's readiness-aware recovery above is what turns a refusal into an occupied/ended/retry verdict.

Clipboard crosses the client/server boundary in two directions, both ending at `navigator.clipboard` — which is the **host** clipboard even when the uatu server runs in a container, because the browser is on the host. Paste reads it and forwards down the PTY (`clipboard.ts` shortcut handlers). Copy has two paths: xterm-owned selections go through the Windows-Terminal-parity shortcuts, while mouse-mode TUIs (Claude Code, opencode) emit OSC 52 up the PTY, which `client.ts` bridges via `term.parser.registerOscHandler(52, …)` → `createOsc52Handler` in `clipboard.ts`. The bridge is write-only by construction (read queries get no response — no exfiltration path), caps decoded payloads at 100 KB, and reports every accepted write through a pane-scoped toast in `panel.ts` so clipboard poisoning is always visible — the notify behavior is fixed, not configurable. A gestureless `writeText` rejection (Firefox/Safari) promotes the toast to its Copy-button form, which performs the write inside the click.

> **Upgrade hazard.** The terminal is constructed with `allowProposedApi: true`
> because the search addon's decoration options are still proposed API in xterm
> 6 — calling them without it throws rather than degrading. Proposed APIs can
> shift across xterm minors, so read their changelog when bumping the dependency.

## Follow mode

uatu is a single-mode app. There is no Author vs. Review distinction; the only behavioral toggle is **Follow**, surfaced as a switch in the sidebar header. The full contract is specified in `openspec/specs/follow-mode/spec.md`; the four rules are summarized in the State lifecycle section above.

| Aspect | Behavior |
|---|---|
| Default `Follow` at boot | on at `/`; forced off when arriving via a direct document URL (e.g. `/guides/setup.md`) |
| `--no-follow` child flag | flips the default at `/` to off (source runs only; the hub never passes it) |
| User clicks a tree row | selection moves; follow turns off (Rule A) |
| User clicks the Follow switch | flips state; turning on jumps to the newest-mtime document; images are not candidates (Rule B) |
| File changes on disk + follow on | selection moves to the changed file (Rule C) |
| File changes on disk + follow off | current file reloads in place if it's what changed; otherwise tree refreshes silently (Rule D) |
| Single-file root (a source run such as `bun run src/cli.ts serve some-file.md`; hub workspaces are folders) | Follow switch disabled — nothing else to follow |
| Sidebar panes available | Change Overview, Search, Files, Git Log, Usage — all always available; toggle via the per-pane visibility menu. Fresh clients start with Change Overview and Files visible (Git Log, Search, and Usage hidden); stored arrangements always win. Usage is chat-fed (`src/chat/usage-pane.ts` paints it; the sidebar owns the chrome) |

The `withProgrammaticUpdate(fn)` helper in `src/sidebar/tree-view.ts` is what makes Rule A reliable: it suppresses the `@pierre/trees` library's `onSelectionChange` callback during initial mount and `resetPaths`-driven refreshes so library-fired selections aren't mistaken for user clicks. That single helper is the root fix for the historical flake on `tests/e2e/preview-renderers.e2e.ts` (issue #45) and the `follow-mode auto-switch` test.

## Find and the active surface

⌘F is owned by the page and searches the active surface, which is tracked from interaction rather than DOM focus. ⇧⌘F searches the whole project. Routing, indexing and project search are described in [docs/architecture/find.md](./docs/architecture/find.md).

## Media zoom

Images, SVGs, Mermaid diagrams and chat media zoom and pan through one engine and one shared fullscreen viewer in `src/zoom/`, which surfaces feed with what they know. The engine and adapter seam, inline zoom, zoom sessions and the viewer are described in [docs/architecture/media-zoom.md](./docs/architecture/media-zoom.md).

## How to extend

### Add a new sidebar pane

1. Add the pane's id + label to `ALL_PANE_DEFS` in `src/shell/state.ts`. The `PaneId` union widens automatically.
2. Add a `<section data-pane-id="your-id">…</section>` to `src/index.html` inside `.sidebar-panes`.
3. Add an entry in `src/sidebar/panes.ts` (`paneId → renderer`) and create the renderer in a new file under `src/sidebar/`.
4. Add a test in `src/sidebar/your-pane.test.ts` (colocated) and an e2e test in `tests/e2e/sidebar.e2e.ts` (or a new feature file if you're starting a separate concern).

### Support a new file kind

1. Update `src/document/classify.ts` to recognize the extension or content signature.
2. If the file type renders to HTML, add a renderer in `src/render/` (mirror the shape of `markdown.ts` or `asciidoc.ts`).
3. Update `src/server/render-dispatch.ts`'s `renderDocument` to dispatch to your renderer.
4. If the file type has a custom preview shape (image, binary, etc.), add it under `src/preview/` and route it from `src/preview/mount.ts`'s `loadDocument`.
5. Cover the new path in `tests/e2e/preview-renderers.e2e.ts`.

### Add a Uatu tool group

1. Create the group in a module of its own (for example `src/chat/uatu-tools/<group>.ts`): a `UatuToolGroup` with a lowercase `name` (the server becomes `uatu-<name>`), `safe` (whether calls run without a permission prompt), one or two sentences of `guidance` naming the tools and their purpose, and `tools`, each with a `[a-zA-Z0-9_-]+` name (`<group>_<verb>`, so the timeline names it "<Group>: <verb>"), a description, a `z.object(...)` input schema and a handler. The handler gets the parsed arguments and `{ conversationId, rootConversationId, signal }`; act only for that conversation's workspace, and return `{ content, isError? }` with text and image entries.
2. Register it once on the registry `registeredChatAgents()` receives (`registry.register(group)`). Claude Code and OpenCode 2.x then offer it to every conversation without per-agent code, and declare `uatu-tools`.
3. Unit-test the handlers directly, and attribution through `invokeUatuTool`. The real-agent checks in `src/chat/claude/real-claude.integration.test.ts` (`UATU_REAL_CLAUDE=1`) and `src/chat/opencode/real-opencode.integration.test.ts` (`UATU_REAL_OPENCODE=1`) show how to prove a tool call end to end with a fixture group.

### Add an HTTP route

1. Add the route to `src/server/routes.ts` inside the `buildRoutes(deps)` function. Use `deps` for anything the handler needs (the watch session, the metrics snapshot, e2e helpers, etc.) — do not reach into module-level state from inside the handler.
2. If the route is prod-only or e2e-only, place it inside the appropriate `mode === "prod"` / `mode === "e2e"` branch and add the required dep to the corresponding `ProdRouteDeps` / `E2ERouteDeps` shape.
3. Both `src/cli.ts` and `tests/e2e/server.ts` will pick up the new route automatically — they each `Bun.serve({ routes: buildRoutes(...) })`.
4. If only the Hub calls the route (an internal path), declare its path as a constant in `src/session-contract/paths.ts`, add it to `INTERNAL_SESSION_PATHS`, key the route with `p(THAT_CONSTANT)` instead of a literal, and have the Hub reach it through the session link (`link.url(THAT_CONSTANT)`). If browsers must not reach it through the Hub, give it a refused class in `classifySessionPath`. `api/route-coverage.test.ts` fails a contract-keyed route that the contract's list or `api/exclusions.yaml` does not cover, and `src/session-contract/session.integration.test.ts` requests every listed path from a real workspace session.

### Break the client/server API contract

Two separate revision families surface in `src/shared/version.ts`; bump the
one that matches what actually broke.

1. **Bundled web client vs. its own server** — if a change renames/reshapes
   state-payload fields or endpoint semantics the shipped SPA depends on,
   bump `BUNDLED_WEB_REVISION` in the same change. The client-freshness
   handshake (`src/shell/freshness.ts`) compares the server's
   `build.bundledWebRevision` (riding every state payload) against the
   client's embedded value, next to the version/commit comparison that
   catches every build mismatch anyway. The revision only adds intent —
   "this break was known" — and forces the stale PWA bundle to reload.
2. **The public wire contract** — if the break is visible to independent
   clients (anything documented in `api/openapi.yaml` / `api/streaming.yaml`),
   bump `hubApiRevision` and/or `workspaceApiRevision` in `api/contract.json`
   for the affected domain instead (`HUB_API_REVISION` and
   `WORKSPACE_API_REVISION` in `version.ts` read it), mirror the pair in the
   OpenAPI `x-uatu-revisions` block, `info.version` and `info.summary`, and
   add a changelog fragment `api/changelog.d/<slug>.md` with migration
   guidance (format in the intro of `api/CHANGELOG.md`; never edit
   `api/CHANGELOG.md` itself, release prep folds fragments in) — CI's
   compatibility gate (`scripts/api-contract/compatibility.ts`) rejects
   breaking contract diffs that arrive without the bump and the guidance.
   A product or bundled-web change alone is NOT a public API break; the
   families move independently.

### Add an e2e test

1. Pick the right feature file under `tests/e2e/` (look at the existing file names — they mirror the `src/` folder taxonomy). If your test doesn't fit any existing file, create a new one named after the feature.
2. Import the shared setup: `import { standardBeforeEach } from "./fixtures";`.
   It boots whichever UI mode the project's device gives (desktop, or touch,
   where it passes through the Files tab and lands on Preview). Three
   kinds of suite are the exception. Chat tests (`chat-*.e2e.ts`):
   `standardBeforeEach` opens the file-tree page without the chat
   token, so each chat file uses its own tokenized chat setup instead. And
   suites that test what only the real CLI serves (`base-path.e2e.ts`, the
   relocated production bundle; `dev-bundle.e2e.ts`, Bun's dev bundle): they
   own a `uatu serve` child run from source through `tests/e2e/real-cli.ts`,
   which says which bundle it serves, and import from `@playwright/test`
   directly instead of the worker fixture. A test that also needs the
   terminal composes the shared setup: `standardBeforeEach`, then
   `authorizeTerminal` (`tests/e2e/terminal-helpers.ts`), since the reset
   ends an earlier authorization.
   Specs that go through a real Hub import `{ test, expect }` from
   `./hub-fixtures`, which spawns a worker's Hub and signs a browser context in
   to it.
3. The harness reset (`/__e2e/reset`) is in `tests/e2e/config.ts`; the workspace fixture lives at `testdata/watch-docs/`.
4. Chat specs drive fake agents through `POST /__e2e/chat` (`handleE2EChat` in `tests/e2e/server.ts`). The harness lists its fakes once, in `E2E_FAKE_AGENTS`, each registered under the agent's shared descriptor (`src/chat/<agent>/descriptor.ts`). One rule covers every id field (a top-level `conversationId`, a `usageRead`'s `outcome.conversationId`, a `usageReport`'s `report.conversationId`, and the addressable ids of items in the fields a control reads, `seed`'s `items` and `older`, `item`'s `item` and `recoverItems`' `items` (any other item field is left untouched), which are the fields `ADDRESSABLE_ITEM_ID_FIELDS` in `src/chat/agents.ts` lists and production's `mapAddressableItemIds` maps: a permission or question's `conversationId`, a tool or background task's `childConversationId`; opaque payloads are left alone): ids must be strings, a leading segment that names a registered agent is a qualifier (`<agentId>:<providerId>`), and any other id, such as `sub:s1:worker`, is a raw provider id. A registered prefix with no provider id after it (`opencode:`) is rejected with 400, and so is a qualifier that disagrees with the selected agent. A control's agent is chosen in this order: its `agent` field, which must name a registered id (any other value, `null` included, is rejected with 400); else the qualifier of the top-level `conversationId`; else that of the usage id; else the first fake. This unknown-prefix guard covers only those owner-selecting ids (the top-level and usage ids): only when none of them names an owner is one with a colon but no registered qualifier, such as `claud:conversation-1`, rejected with 400 rather than sent to the first fake, and a raw top-level id such as `sub:s1:worker` beside a qualified usage id goes to the usage id's owner. Nested item ids never select the fake, so an unregistered prefix there is always a raw provider id. A registered agent id is therefore a reserved leading segment: a raw fixture id that starts with one is read as that agent's qualifier. On a top-level id with no `agent` it selects that agent; it is rejected only when an owner selected independently (by `agent`, by another id's qualifier, or for a nested item id by the control's selected agent) is a different agent; and when it names the selected agent it is stripped as the qualifier. The remedy for such a prefix collision is to send the fixture id fully qualified with its owning agent (`sub:sub:s1:worker` for a raw `sub:s1:worker` under a fake registered as `sub`); the harness then strips exactly one qualifier. The harness strips qualifiers before the fake sees them, except that a `usageReport`'s report is stored and served exactly as supplied, and returns snapshots, summaries and events through production's own wire mappers (`qualifyAgentSnapshot`, `qualifyAgentSummary` and `qualifyAgentEvent` in `src/chat/agents.ts`), so a control qualifies exactly the ids the chat routes do. Every control acts on that selected fake, and every conversation it returns is qualified with that agent; only `stats`' `usageReads` lists the reads of all fakes. `{ action: "agents", count: n }` offers the first `n` fakes (`n` an integer from 1 to the number of fakes, otherwise 400); the second is the `claude-fixture` fake, registered as `claude`, and the third the `antigravity-fixture` fake, registered as `antigravity` with Antigravity's own declaration. `{ action: "agents", stack: "opencode-v2" }` instead swaps in the real OpenCode 2.x stack over a scripted fake server (the only stack; any other `stack`, `null` included, is a 400, and a `count` beside it may only be 1); its `{ action: "opencode", op }` controls (`launchWorker`, `settleWorker` and the rest) go straight to that scripted server, ignore `agent` (even an invalid one), and work in bare session ids (a qualified `conversationId` is stripped first, and an empty one such as `opencode:`, or one another registered agent owns such as `claude:…`, is rejected with 400). To give specs another agent, append a fake to the list.

## Run and test

```bash
bun run dev               # dev hub on :4702 with testdata/watch-docs (user dev / dev)
bun test                  # unit + integration suite (~18s)
bun run test:e2e          # Playwright (one worker per core up to 8; UATU_TEST_WORKERS overrides)
bun run build             # compile single-file dist/uatu binary
bun run check:licenses    # audit npm dependencies
bun run bench:render      # informational render baseline
```

For tighter loops:

- `bun test src/sidebar/git-log.test.ts` — single file
- `bun x playwright test tests/e2e/mermaid.e2e.ts:127` — single e2e test
- `bun run dev --no-open` — start the dev hub without opening a browser
