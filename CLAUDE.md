# CLAUDE.md — agent guidance for uatu

uatu is a local Bun-served PWA that watches a docs tree and previews
Markdown / AsciiDoc with an embedded terminal.
See `ARCHITECTURE.md` for the deeper picture (runtime, request lifecycle,
state lifecycle, terminal subsystem, follow-mode rules, how-to-extend
recipes).

## src/ folder map

`src/` is organized by feature. Three entrypoint files live at the root
(`app.ts`, `cli.ts`, `styles.d.ts`); everything else is in a folder named
after the running app's region or a coherent domain.

```
src/
├── app.ts          SPA entry — DOM queries, init calls, event wiring
├── cli.ts          CLI entry — `uatu hub` dispatch + the session child the
│                   hub spawns (internal `serve`) + its Bun.serve assembly
├── styles.d.ts     CSS module type declarations
├── index.html, styles.css, assets/, assets/fonts/
│                   (the bundled Hack Nerd Font Mono lives here — it's
│                   the default for *every* monospace surface in the
│                   app, served at /assets/fonts/, with siblings for
│                   the upstream license texts)
│
├── chat/           the agent chat surface — shared seam + machinery at
│                   the root (provider/types/adapter/agents/replay/
│                   receipts/client/validation/timeline-renderer/ui;
│                   adapter is the coordinator: the provider handle, the
│                   event pump's one dispatch order, the admission lane,
│                   receipts, live turns, configurations and the activity
│                   signal, over its modules in adapter/ — errors (what
│                   it throws to callers), conversation-projection (one
│                   conversation's timeline, the projection store and
│                   worker-result provenance), reversible-history (Undo,
│                   Redo, Revert, Restore), interactions (permission and
│                   question requests, notifications), background-recovery
│                   (background tasks and wakeups, their recovery cycles
│                   and actions), worker-accounting (subagent spend
│                   attributed to launcher rows), dock (the Dock: the
│                   Composer's pending steers and held messages, the
│                   submission decision) and history-reader (Native
│                   history pages into the displayed conversation);
│                   history-position names where an older-history page
│                   continues, valid while the conversation only grows;
│                   ansi renders tool output as terminal text against the
│                   terminal's palette; media-viewer opens attachments and
│                   visuals in zoom/'s shared viewer behind the blob:/same-
│                   origin source guard; attachment-view is the one contract
│                   for the attributes that let an attachment open in it;
│                   conversation-totals folds priced
│                   usage carriers and task rows into the cost receipt, which
│                   receipt-view itemizes by agent, type, or model;
│                   task-inspection drives the running-task drill-down —
│                   an agent task's live child transcript, a shell task's
│                   output tail, and the re-read from disk that follows a
│                   run which streams nothing; draft-insert is how the
│                   preview attaches quotes to the selected (or a new)
│                   conversation's draft, never as draft text;
│                   quote-chip renders a quote attachment as a chip (the
│                   composer strip, sent and queued messages) and opens
│                   it read-only; surface says whether the
│                   chat is the surface in front, which the hub switcher's
│                   viewed acknowledgement also reads; login-action says
│                   where a missing login is fixed: the Hub's Settings, or
│                   the agent's own command outside a Hub; keyboard submission
│                   steers by default, with Alt/Option+Enter queuing while a
│                   steering conversation is busy — the dock is one list, steers in
│                   OpenCode's inbox first, then the Uatu-held queue; an
│                   immediate-steering agent gets the same keys, but its steer
│                   goes to the running turn at once and never enters the dock;
│                   turn-liveness holds the agent-neutral facts each
│                   normalizer writes so image capture knows when a reply's
│                   text is final and its turn has ended; path-agent-runtime
│                   is the runtime for an agent found on PATH, discovery plus
│                   one version probe that answers at its 10 s deadline and
│                   reaps its process group in the background, which Claude
│                   Code and Antigravity configure;
│                   managed-process stops a runtime's child process group
│                   (SIGTERM, grace, SIGKILL) and keeps a bounded copy of
│                   its output;
│                   pending-interactions holds the permission and question
│                   requests an agent waits on through callbacks (settle
│                   once, cancellation, abandonment, reconnect lists);
│                   push-queue is the async queue behind a provider's
│                   events(); tool-images keeps a tool result's images as
│                   images (thumbnails, or "Screenshot not retained"), never
│                   as text; uatu-tools/ is the agent-neutral registry of
│                   Uatu's own agent tools, offered in named groups as MCP
│                   servers `uatu-<group>` (Zod schemas, handlers given the
│                   qualified conversation id, unattributed calls refused),
│                   which Claude Code (claude/uatu-tools: an SDK server per
│                   group per conversation) and OpenCode 2.x
│                   (opencode/v2/uatu-tools: client MCP per server) adapt,
│                   and the shared seam `add-chat-as-unit`'s `uatu-chat`
│                   group registers on; uatu-tools/display-name names those
│                   tools for people ("Render: open") from either agent's
│                   raw name, only for the groups and tools it lists as
│                   offered; uatu-tools/render-requests holds the
│                   session's render requests for the user's open tabs: the
│                   conversation's latest prompter, settle once, first claim
│                   wins, the page holder's claim id, bounds and timeouts) and
│                   render-tools is the `uatu-render` group built on it
│                   (render_open and the page's snapshot, actions and
│                   screenshots, wording the tab's answer for the agent);
│                   render-indicator owns the selected conversation's
│                   render page: the composer's "Agent is viewing <path>"
│                   line, the touch Chat tab's viewing mark, and the state
│                   the preview header's badge reads; the preview connects
│                   its Watch control at boot; tab-label composes the touch
│                   Chat tab's accessible name from its owners' parts;
│                   agent-specific stacks below the seam, each with a
│                   descriptor.ts (the agent's id, name and declared login,
│                   which cli.ts registers and the Hub's Agent accounts read), in
│                   chat/opencode/ (the loopback server runtime, which
│                   decides the spawned server's generation from its
│                   readiness answer; agent-runtime, which wraps it for the
│                   chat service and holds the per-generation provider
│                   factories; + one stack per OpenCode generation:
│                   v1/ is the 1.x provider on `@opencode-ai/sdk` and its
│                   normalization, v2/ the 2.x provider on
│                   `@opencode/client`; the shared normalization core sits
│                   at the root), chat/claude/ (probe runtime,
│                   per-conversation SDK sessions, transcript reader,
│                   model catalog, normalization, account: what
│                   `accountInfo()` says about the login, transcript-index:
│                   incremental reading of one transcript file behind
│                   every history page, undo turn and paused cron) and
│                   chat/antigravity/ (runtime: the `agy` PATH runtime;
│                   connection: one `agy acp` process over the official
│                   ACP SDK, owned from spawn to group cleanup; provider:
│                   a process per live conversation and replay history;
│                   normalization; catalog: models and thinking levels;
│                   transcript: agy's own transcript, read-only, for what
│                   replay omits; pricing + prices: turn cost from the
│                   generated models.dev snapshot). registered-agents lists
│                   the offered agents in picker order, which cli.ts
│                   registers. One conversation is
│                   owned by one agent for life; ids are agent-qualified
│                   on the wire (`<agentId>:<providerId>`). Each agent's
│                   `sdk-coverage.ts` holds the hand-kept annotations for
│                   the SDK coverage report (`bun run coverage:agents`,
│                   scripts/agent-coverage.ts → the dashboard issue
│                   #480, published by the agent-coverage workflow)
├── find/           ⌘F — active-surface tracking (which surface the user is
│                   working in, tracked from interaction, NOT from DOM focus),
│                   the shared find bar and its pluggable engines (preview and
│                   terminal), text indexing, matching, and highlight painting
├── shell/          boot, events, live-channel + live (the page's one
│                   brokered live stream and its lifecycle recovery),
│                   history, url, connection, pwa, follow,
│                   follow-rules, state, storage, freshness (client/server
│                   build-identity handshake), ui-mode (per-device
│                   touch/desktop mode on <html>; narrow-layout-offer offers touch
│                   layout to a desktop window narrowed over a preview), desktop-viewport (desktop
│                   visible rectangle and device safe areas), tab-bar (touch mode's
│                   Files/Preview/Chat/Terminal tabs: a bar along the bottom,
│                   or a rail inside a wide side inset), screen-edges (the
│                   pure rule for what the screen's edges ask of touch mode:
│                   where the tab bar goes, the top allowance under a bare
│                   rounded corner, the status cluster's corner; screen-edges-stamp
│                   writes it to <html>), split (touch
│                   mode's split view: Preview beside the active tab on a
│                   roomy viewport, with its control, divider and
│                   reading-position carry, and where a bar or sheet over
│                   Preview goes; split-layout holds its pure
│                   rules), scroll-clamp (puts back a window the platform
│                   left scrolled past its document), switcher (the
│                   workspace switcher: the tab bar's fifth button, the
│                   desktop chip, one dialog saying where you work;
│                   switcher-model holds its own pure rules) + hub-nav (the
│                   Hub's part: workspace list, live activity, and session
│                   reconciliation) + checkout-model (pure Hub checkout
│                   classification, naming, ordering, grouping, row rules,
│                   the badge's count and activity folding)
│                   + switcher-checkouts (the Checkouts DOM view: a listbox
│                   of rows and repository groups only, each row's More
│                   actions button in a layer beside it, its menu, and
│                   `+ New`) + hub-return (remembers this page's location
│                   for the Hub pages' Back), worktree-dialog
│                   (the one client worktree dialog and its menus, embedded
│                   in both the switcher's + New and row actions and the
│                   Hub dashboard) + worktree-live
│                   (its `worktrees` live-invalidation subscription),
│                   attention-notice (the in-page "needs your answer"
│                   notice for other workspaces), front-surface (whether
│                   the Preview is the surface in front, and its change
│                   event), personal-live (the page's one shared
│                   `personal` subscription), document-changes (tells
│                   views the known documents changed) — the app-wide chrome and
│                   the appState singleton
├── preview/        the right pane — mounting rendered HTML, view-mode
│                   chooser, layout (split/stacked), diff view,
│                   svg-images (visibility-bound image loading and suspension),
│                   mermaid (theme, lazy-render re-observation), media-zoom
│                   (inline zoom and the viewer for preview images and
│                   diagrams, and the zoom session that carries them across
│                   edits of the shown file),
│                   responsive-pick (a responsive image's source selection
│                   and the pick the viewer waits for), anchors,
│                   image/binary fallbacks,
│                   metadata card, code-block decorations; frame-bridge/ is
│                   the bridge script inside sandboxed HTML preview frames
│                   (added by this change) and the element path, line lookup
│                   and element picker it shares with the in-page preview,
│                   with mark-set (the picker's pure box and set rules: the
│                   blocks a box covers by half or more, tap to toggle, at most
│                   10), press-rules (tap, scroll or long-press box,
│                   the finger scroll's fling, and edge auto-scroll speed)
│                   and scroll-chain (which scrolling area a finger drag,
│                   fling or box edge moves: the nearest that can, out to
│                   the viewport);
│                   its snapshot (bounded outline with per-load refs),
│                   actions (click/fill/press/scroll, contained to the token
│                   path), screenshot (html-to-image, bounded) and render-ops
│                   (one `render` command to one `render-result`) serve an
│                   agent's render page; render-performer is the tab that
│                   claims a render request and runs it in a hidden frame,
│                   and render-watch shows that frame in a panel by
│                   restyling it in place; render-badge is the header's
│                   "Agent is viewing this file" badge;
│                   marking for chat: quote (the one quote format, also
│                   for several elements, the prompt quotes are sent in,
│                   and the parser that reads them back), marking
│                   (what can be marked, adding a quote, the confirmation),
│                   add-to-chat (the selection action), element-picker;
│                   review mode: review (toggle and panel), review-store
│                   (the Hub's per-user comment list, revisioned writes),
│                   review-model (its pure order, message and flag rules)
├── media/          page-local controller (one source/generation/captured order),
│                   paused preview presentation, persistent dock, and measured
│                   viewport reservation; playback never enters personal state
├── zoom/           media zoom for the preview and chat — the engine
│                   (transform: fit, clamp, anchored zoom, the viewer's
│                   keep-visible and inline cover pan bounds, actual pixels;
│                   gestures: the pan/pinch/tap/double-tap state machine fed
│                   by Pointer or Touch events; motion: the intent-to-
│                   transform step, keyboard pan and the commit-at-rest
│                   protocol both surfaces share; announce: the polite live
│                   region for zoom-level changes; wheel: the viewer's wheel
│                   deltas in pixels; actions: the toolbar
│                   actions and their names, shared by both toolbars), the media descriptor
│                   (media: kind, identity, link, small-media test), the
│                   inline controller (inline: a frame holding the clip,
│                   which holds the activator, and the toolbar beside the
│                   clip, never inside it; no wheel listener, touch-action by zoom
│                   state; the zoom carry that matches re-rendered media;
│                   toolbar-placement puts its compact toolbar where it
│                   shows, clear of the page's sticky and fixed elements),
│                   and the one shared fullscreen viewer (viewer:
│                   `dialog.media-viewer`, layout committed at rest and
│                   exposed as `data-zoom-state`). Surfaces pass in what they
│                   know; zoom/ imports nothing from preview/, chat/ or
│                   shell/ (boundary.test.ts), so zoom is never persisted
├── sidebar/        the left pane — tree-view, recent-model/recent-view
│                   (incremental disk-write projection and windowed list),
│                   ignored-visibility (Files options), panes
│                   shell/render, change-overview, git-log, files-filter,
│                   search-pane (⇧⌘F project search: pane + result model +
│                   open-and-jump), pane-stack (the pure height allocation
│                   with per-pane minimums); in touch mode the whole pane
│                   stack renders fullscreen as the Files tab, an accordion
│                   with one pane expanded
├── terminal/       the embedded xterm panel — client + server +
│                   auth + pty + pane-state + panel UI
├── cli/            CLI domain — parse (flags, usage text, and the refusal
│                   a user-shaped `serve` gets) and output (TTY banner +
│                   indexing status); cli.ts imports these
├── server/         routes (single source of truth for the HTTP route
│                   table + the shared fetch fallback), media-delivery
│                   (indexed revision-bound range streaming) +
│                   media-http-boundary (the narrow shared Node response writer
│                   preserving media lengths/cancellation; other traffic keeps
│                   the private Bun listener and HTMLBundle/upgrade semantics), watch-session
│                   (coordinates incremental document updates and recovery),
│                   file-observer (native recursive directory observation,
│                   shared subscriptions and bounded discovery; Chokidar is
│                   the polling/unsupported-platform fallback), file-index
│                   (path map, bounded classification and event batches),
│                   repository-refresh (independent, paced Git
│                   collection) + git-observer (event-driven Git metadata
│                   watch, plus the working tree for narrow roots and the
│                   content watcher's excluded paths; collection every 5 s
│                   only as the polling fallback),
│                   newest-document (incremental Follow catch-up),
│                   roots (resolution + one-shot scanning),
│                   search (content sweep over the watched roots),
│                   render-dispatch, render-paths (which workspace file a
│                   render_open path may name), render-wrapper-css (build-time
│                   theme CSS for the Markdown/AsciiDoc/SVG render wrapper),
│                   static-files, navigation, port-probe
├── document/       document + repository git concerns — metadata, diff,
│                   classify, git-base-ref, git-data (the repository-level
│                   sweep: changed files, commit log, repo metadata),
│                   language detection
├── render/         source → HTML (markdown, asciidoc, mermaid sanitization)
├── ignore/         engine + config (the `.uatu.json ignore` block — explicit
│                   exposure excludes, narrow build/dist output includes, and
│                   legacy initial ignored-visibility defaults)
├── hub/            `uatu hub` — self-hostable session server: config,
│                   state-dir, registry (stable workspace slugs), backend
│                   (SessionBackend seam + local-process impl), proxy
│                   (HTTP/WS + token brokering), live-broker (refcounted
│                   child-topic subscriptions fanned out to every page's
│                   one `/api/hub/live` stream, plus one hub-lifetime
│                   activity watch per running workspace; it also owns
│                   per-user presence, see presence.ts, which holds pushes
│                   while a session page is visible) + activity-marks
│                   (its finished/viewed marks, persisted in the state dir),
│                   auth (users + the server-side session store, one id over
│                   cookie/bearer transports + rate limit + CSRF),
│                   worktree-* (the linked Git worktree service — git
│                   probes, journal, reconciler, rename/delete guards — and
│                   its published JSON family at `worktree-api.ts`,
│                   `/api/hub/worktrees`), agent-account-* (Settings →
│                   Agent accounts: the machine's OpenCode and Claude Code
│                   logins through the Hub's own short-lived agent runtimes,
│                   login attempts, loopback-redirect delivery, and the
│                   notice that tells running workspaces; the pane is
│                   `agent-accounts-pane.ts`), hub-return (the pinned
│                   "← Back to <label>" on the dashboard, Add workspace and
│                   Settings, the stopped-session page's record of its
│                   location, and hubUserScope: the per-user storage scope
│                   the proxy names on session pages), pages, server, main
├── session-contract/  the private agreement between the Hub and a workspace
│                   session, server-only and imported by both sides (never by
│                   the browser bundle, never one side from the other): spawn
│                   (serve argv, stdio, ready-line formatter and parser),
│                   bootstrap (fd-3 policy bootstrap + readiness proof), policy
│                   (chat-policy signing and verification), paths (the
│                   `/s/<id>/` base path, the internal session paths, and
│                   `classifySessionPath`, which says what the Hub does with a
│                   session path), html-view-refusal (the one answer to an
│                   unauthorized HTML-view request, from the session or the
│                   Hub, so probes learn nothing), headers (what crosses the
│                   hop), token (the
│                   session token), link (the session link: the Hub's one
│                   handle to a running session); its real-process check is
│                   `session.integration.test.ts`, its test adapter
│                   `tests/contracts/session-link.ts`
├── watchdog/       main + capture — heartbeat-driven hang recovery
├── debug/          cache + metrics + the heartbeat integration test
├── pwa/            PWA assets, shared browser notification enrollment UI,
│                   and the hub's push-only service worker
└── shared/         html, types, license-check, version, worktree-contract
                    + worktree-branches (the worktree wire DTOs/errors and
                    branch/destination rules shared by client and Hub),
                    document-updates (versioned snapshots/patches and the
                    keyed reducer used by Hub and browser), hub-return (the
                    Back location's storage key and record,
                    createHubReturnRules: its URL, label and credential
                    rules, and writeWhileShown: when to write it, shared by
                    the session page and the stopped-session page),
                    revision-url
                    (a watched file's URL without its revision, shared by
                    the preview's SVG loader and zoom's media identity),
                    while-inert (runs a step with an element inert, then
                    restores its original state),
                    srcset (a srcset's candidates by the HTML parsing rules,
                    shared by the preview's pick and render/'s sanitizer),
                    render-wrapper-url (the render wrapper's URL rules, shared
                    by the token route, the frame bridge and the performer),
                    render-viewport (the viewports render_open may ask for),
                    link-click (whether a link click carries a modifier,
                    shared by inline zoom and the preview's anchors),
                    review-comments (the review comment shape and limits,
                    shared by the Hub store and the review panel),
                    chat-limits (the chat prompt's byte limit, shared by
                    the prompt route and the review panel),
                    page-scroller (which element scrolls the page: the body
                    in an installed app in touch mode, the document's
                    scroller anywhere else),
                    zoom-free-text (the text size that keeps a touch text
                    control from zooming on focus, and the page's resting
                    scale on the root, which the device insets are divided
                    by; inset-discipline.test.ts keeps `env()` insets to the
                    two `--device-safe-*` definitions),
                    corner-allowance (the top allowance under a rounded
                    corner no inset covers, self-contained so the Hub's
                    pages embed its source)
```

Outside `src/`: `desktop/macos/` is **UatuCode Desktop**, the SwiftUI macOS
hub client (Xcode project `UatuCodeDesktop`). It is connect-only: no
embedded binary, no process supervision — it logs in to configured hubs
(session id in the Keychain, presented as `Authorization: Bearer` natively
and injected as the hub cookie for WebViews; see `ARCHITECTURE.md`). Its CI
is path-filtered (`.github/workflows/desktop-ci.yml`); it builds with plain
`xcodebuild`, no CLI build required.

## Conventions

- **`src/` is product code only.** Test harnesses live in `tests/`. The
  E2E Playwright server is at `tests/e2e/server.ts`, NOT in `src/`.
- **Tests are colocated.** `foo.ts` and `foo.test.ts` are siblings; no
  parallel test tree under `src/`.
- **The HTTP route table is declared once** in `src/server/routes.ts`
  via `buildRoutes(deps)`. `cli.ts` (prod) and `tests/e2e/server.ts`
  (e2e) both call it with mode-specific deps. Internal Hub-facing routes
  (the ones only the Hub calls) are keyed by constants from
  `src/session-contract/paths.ts`; public and browser routes stay literal.
- **Hub and session code meet only in `src/session-contract/`.** Session
  code (`cli.ts`, `cli/`, `server/`, `terminal/`, `chat/`) does not import
  `src/hub/` for any part of that agreement, and Hub code reaches a running
  session only through its session link.
- **appState lives in `src/shell/state.ts`.** It's a module-level
  mutable singleton. Other modules import it directly; do not duplicate.
- **Cross-cutting helpers** like `escapeHtml` live in `src/shared/`.
  Don't reach into `app.ts` for them — that path has caused
  circular-import TDZ bugs.
- **`serve` is internal.** Users run `uatu hub`; a user-shaped `uatu serve`
  prints the hub bootstrap steps and exits non-zero. `serve` is reached only
  by the hub's spawn (`--exit-on-stdin-close`) and by source runs
  (`bun run src/cli.ts serve …`, e.g. `tests/e2e/base-path.e2e.ts`).
- **Client URLs go through `appUrl()`** (`src/shared/app-url.ts`) — never a
  root-relative `/api`/`/assets` literal; `shared/app-url-discipline.test.ts`
  enforces it. This is what makes a session relocatable under
  `--base-path` (which the hub relies on). Hub-level URLs go through
  `hubUrl()`, and a workspace's Hub page (`/s/<id>/`) through
  `hubWorkspaceUrl()`.
- **Run OpenSpec as `bun run openspec …`**, the version `package.json` pins.
  Where a generated OpenSpec skill says `openspec …`, use this command instead:
  a global install may be older. Refresh the skills with
  `bun run openspec:skills`, never by hand; CI checks them.
- **Tests never write into `openspec/`.** E2E screenshots and evidence
  reports go to Playwright's `test-results/` and the HTML report through
  `tests/e2e/evidence.ts`. Screenshots are opt-in: `captureScreenshot` and
  the per-file screenshot helpers built on `evidenceRequested()` do nothing
  unless `UATU_E2E_EVIDENCE=1` (attach to the report),
  `UATU_E2E_SCREENSHOTS_DIR` or the gallery's `UATU_CAPTURE_CHAT_SCREENSHOTS=1`
  is set; a test must never depend on a screenshot. A change's `screenshots/` folder
  is PR evidence, assembled at PR time by running the relevant suite with
  `UATU_E2E_SCREENSHOTS_DIR=openspec/changes/<change>/screenshots`; it
  travels with the change to the archive. `tests/evidence-discipline.test.ts`
  fails any test that names a change folder.
- **Gallery regeneration is opt-in.** Standard tests leave committed evidence
  unchanged; explicitly requested gallery refreshes use the commands in
  `docs/screenshots/opencode-chat/README.md`.
- E2E tests live in `tests/e2e/` under feature-named files
  (`mermaid.e2e.ts`, `sidebar.e2e.ts`, `document-tree.e2e.ts`, etc.) —
  there is no monolithic `uatu.e2e.ts`.
- **Prefer e2e tests for user-facing behaviour.** Verify a UI change with a
  Playwright test that drives it with real clicks and keys at desktop and
  touch sizes. Keep unit tests for pure rules (parsers, classification,
  contracts, Git readers).
- **The follow-mode capability** owns the Follow toggle, its four rules
  (Rule A user click, Rule B chip click, Rule C/D file event), and the
  `TreeView.withProgrammaticUpdate(fn)` guard that distinguishes real
  user clicks from library-fired callbacks. Spec at
  `openspec/specs/follow-mode/spec.md`.
- **Document updates are incremental.** Serve the shell while discovery runs.
  Use the observer's events and supplied stats to update the index; ordinary
  edits and idle timers must never initiate a whole-tree scan. File delivery
  and Source/Rendered content must not wait for Git. Only full snapshots may
  be coalesced in the Hub queue; dropping a document patch loses its predecessor.
  Browser preview and provenance work must check file revision and selection
  ownership before updating content or caches.

## Release-note discipline

- Public release notes describe the user-visible delta from the latest stable
  `v*` tag. Git history may retain the feature work and subsequent corrections
  that produced that final behavior.
- Before preparing or merging a `fix` PR, determine whether the broken behavior
  exists in the latest stable release. Stable regressions remain visible
  `fix(...)` entries. A correction that only stabilizes functionality added
  after the latest stable tag keeps its truthful `fix(...)` PR/commit title,
  but the PR body must contain a Release Please override before squash merge:

  ```text
  BEGIN_COMMIT_OVERRIDE
  chore(scope): stabilize the unreleased feature before release
  END_COMMIT_OVERRIDE
  ```

- Routine dependency updates are `chore(deps)` and hidden. Only dependency
  updates that remediate a known vulnerability use visible `fix(deps)` notes;
  name the security reason rather than merely the version bump.
- Curate generated notes through overrides on the source PR, not by editing the
  Release Please PR. If an override is added after merge, rerun the Release
  Please workflow so it rereads the merged PR body.

## Commands

- `bun run dev` — dev hub at `http://127.0.0.1:4702/` (`dev/hub.json`, user
  `dev` / password `dev`) with `testdata/watch-docs` registered and opened
- `bun test` — unit suite, one file at a time (about 3 min on a CI runner)
- `bun run test:ci` — the same suite in parallel, and what CI's required
  `unit` job runs: `scripts/test-ci.ts` runs `bun test --parallel=N` (N
  worker processes, each file isolated) with `tests/unit-timings.json`
  starting the slowest files first; the longest file,
  `src/hub/worktree-lifecycle.integration.test.ts`, sets the floor (4
  workers on a 6-core laptop took about 70 s, against about 280 s one file
  at a time). Under that contention a test must wait for the event it asserts
  on (a process exit, a pump that has handled an event), never for a fixed
  delay, and a test driving real processes or real Git may need a budget
  above the 5 s default.
  Refresh the timings with `bun run test:ci --update-timings` when files
  move a lot
- Worker count, for `test:ci` and Playwright alike: one per available core
  (`os.availableParallelism()`), from 1 to 8, so CI's 4-core runners get 4.
  `UATU_TEST_WORKERS=<n>` sets it exactly, past 8 too (up to 1000). One helper,
  `scripts/test-workers.ts`; `scripts/playwright-policy.test.ts` holds the
  policy. The ceiling limits load, not ports: e2e ports are per worker slot,
  and every e2e run refuses a resolved count (including `--workers`) whose
  port ranges would overlap or include browser-blocked ports (≤ 10080)
  (`checkPortLayout` in `tests/e2e/ports.ts`); the host's ephemeral range is
  not checked
- When developing Uatu inside a Hub-managed workspace, credential tests may
  discover Uatu's projected Git/SSH wrappers. Use a clean tool environment for
  those tests; do not change product behavior to accommodate nested projection.
- `bun run test:e2e` — the whole Playwright suite, both projects (about 870
  tests, one worker per core up to 8, `fullyParallel`, retries only on CI).
  CI splits the `e2e` project into four legs (`UATU_E2E_LEG=k/4`, see
  `playwright.config.ts` and `scripts/e2e-legs.ts`): whole spec files packed
  largest first by the per-file worker milliseconds in
  `tests/e2e-timings.json`, a file missing from it weighing the median. LPT
  on the seed data predicts about 9–11 min per leg on a 4-core runner. CI runs
  `perf` in its own job, then merges their blob reports into one HTML report.
  Unset, `UATU_E2E_LEG` runs the whole project. Refresh the timings when files
  move a lot: `gh run view <run-id> --log > run.log` for one or more green
  runs, then `bun run scripts/e2e-timings.ts run*.log`
- `bun run test:e2e:perf` — only the `perf` project: tests tagged `@perf`
  that hold a frame, interaction, or load budget (chat-follow-stability,
  the long-output shell test, hub-live-stream), at most 2 workers.
  `bun run test:e2e:no-perf` (the `e2e` project) skips them. Tag a new
  budget test `@perf`; make deterministic work counters its pass criterion
  and keep wall-clock time as evidence or a loose guard.
  The 2-worker cap counts only perf workers. In a combined
  `bun run test:e2e`, perf tests share the machine with the functional
  workers: on an 8-core machine up to 7 beside one perf worker, 6 beside two
  (CI's 4-core runners run `perf` in its own job). For the old load, run
  `bun run test:e2e:perf` alone or set `UATU_TEST_WORKERS=4`.
- `bun run build` — compile the single-file `dist/uatu` binary
- `bun run check:licenses` — license audit
