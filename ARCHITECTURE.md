# Architecture

This document is the codebase-orientation guide for **uatu** (a.k.a. UatuCode). It's written for a new contributor — human or AI — who wants to know what the moving parts are, where to look for each one, and how a request or state change flows through the system.

For the user-facing pitch (features, install, usage), see [README.md](./README.md). For terse navigation cues during a Claude Code session, see [CLAUDE.md](./CLAUDE.md).

## What uatu is

`uatu` is a Bun-served Progressive Web App that watches a directory of docs and source, previews Markdown and AsciiDoc with Mermaid diagrams, surfaces the repository's change context (changed files, diffs, git log), and (where supported) hosts an embedded terminal in the same browser tab. It runs as a hub (`uatu hub`) on a machine you own: a login-gated daemon that runs one loopback-only session child per workspace and is the only server a browser talks to. There is no cloud component. It ships as a single Bun-compiled binary or runs from source.

### Personal chat preference state

`src/hub/personal-chat-preferences.ts` stores version-1 per-account policy in
`personal-chat-preferences.json` under the leased private Hub state root.
Missing records default ON/revision 0; unsafe, corrupt, unreadable or unsupported
files make the store unavailable. Serialized compare-revision writes prepare a
0600 temporary file, sync it, then atomically rename before publishing memory
state. A failed commit retains all prior account records, including OFF.
This is separate from Hub-wide preferences, per-workspace personal state and
device/browser storage.

Authenticated GET/PUT `/api/hub/settings/chat-preferences` select identity only
from the verified session, use no-store responses and a closed versioned body,
and reject stale updates with current own-account state. Cookie PUTs retain
same-origin checks. Settings refreshes on focus/visibility/reconnect and confirms
saves only after persistence. The workspace switcher links to Settings.
Eligible workspace mutations resolve the initiating account's current
policy server-side; browser storage/display is not policy authority.

The local backend now generates an independent 256-bit policy secret and fresh
instance identity per spawn. A dedicated private descriptor (separate from
lifetime stdin/stdout) first requires the child's non-secret readiness marker;
old/non-consuming children receive no secret. Early CLI initialization consumes
and closes it before runtime/tool startup. The listening child answers a bounded,
domain-separated challenge at its base-path internal proof endpoint. Only a
verified proof gives the session link its signing authority, held in the link's
closure (`session-contract/link.ts`); Hub code can ask the link to sign but
cannot read the key. Missing,
invalid or timed-out bootstrap/proof leaves explicit unavailable trust, including
with a null terminal token; workspace credentials never seed this authority.
Stop/exit/replacement withdraws trust and clears key buffers. Source and compiled
children use the same protocol. The authenticated proxy strips reserved caller
headers and signs only prompt/delivery/send-now actions, binding account scope,
preference revision, instance, workspace, canonical action path and body digest.
Child verification adds request-local `ChatActionContext` to qualified service
dispatch; existing primary authentication/origin/ownership gates are unchanged.
Untrusted children receive no unsigned principal: the Hub adds neutral
automation-unavailable feedback to accepted steer results instead.

In degraded mode, `proxy.ts` supplies a separate opaque operation-receipt token,
derived using a Hub-private per-running-child random key and the authenticated
account/action/request ID. The body keeps its original correlation ID. This
token is an untrusted idempotency namespace, not principal or policy authority:
the child passes it separately from verified `ChatActionContext`, after all
existing access gates, and it can never enable automation. Caller-reserved
headers are stripped; tokens are absent from shared replay. A bounded Hub
receipt cache retains the first degraded feedback decision (1,000 entries,
512 KiB, up to 15 minutes from the proxy decision). Losing either that snapshot
or the adapter receipt ends composite replay protection; neither is durable.

The adapter retains the first policy and primary/follow-up result in an
account-scoped composite receipt, holding the existing parent admission lane.
After acknowledged admission/resume and pending-state commit, fresh scoped
blocker evidence can authorize one internal background-all call without
recursive lane entry. Primary uncertainty skips follow-up; bounded waits and
late read-side reconciliation never add delayed mutations. Follow-up refusal
or uncertainty preserves the accepted message. Receipts are memory-only,
bounded by count/bytes and settled TTL; expiry, eviction or adapter/process
restart ends protection, with no automatic reload/reconnect replay.
Native steer/resume unknown retention is independent of policy context. Queue
conversion/Send now browser transport failures and 5xx retain page-local
uncertainty and recover read-only without disturbing the composing draft.

`CompactDisclosure` in `compact-work.ts` owns Workers and Pending disclosure
policy in a page-local, 200-conversation cache with separate desktop/touch choices.
Touch starts collapsed. Selected desktop UI mode opens each new active-worker or
nonempty pending batch; deliberate collapse holds until that batch ends, and
settlement never forces collapse. Finished-only history is not a new batch.
Native DOM state is observed before repaint so a human toggle cannot be
overwritten while its deferred event is pending; matching programmatic toggle
echoes and mode changes do not create user choices. Null selection during refresh
does not end work. The same module folds
retained canonical projection occurrences, not child IDs or launcher counts,
and separately names uncertainty. Existing
inspection/stop owners render expanded rows; warnings/batch actions remain
outside collapse. `hold-to-queue.ts` owns the Send gesture and `queue-discovery.ts`
owns its device-local learning hint. Keyboard submission uses fixed Steer with
Alt/Option+Enter for Queue. Attachment and configuration controls stay inline;
the existing picker and header options retain their own actions. Geometry
continues through the measured work dock/viewport and coordinated scroll owner.

### Personal worker dismissal batches

The Workers action sends one conditional group to the Hub's personal dismissal
resource. The store admits every exact target before its workspace lifecycle
lane, validates the group against one compact complete child evidence read, and
atomically saves the selected changes together. Trusted activity during a save
still retires affected marks; client observation fences keep active work visible.
Singleton dismiss/retire ordering and the version-1 private store remain unchanged.
The child reuses the adapter's owned current-history read and provider complete
coverage, not a cached browser projection. Transcript text and tool output never
enter the compact evidence response. Legacy incomplete sources retain a bounded
fallback and fail closed on exhaustion. See
[the dismissal protocol guide](api/guides/worker-dismissals.md) for bounds,
failure behavior and remaining provider-read costs, and
[dismissal read architecture](docs/worker-dismissal-read-architecture.md) for
storage ownership, evidence deadlines and browser-cache recovery.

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
- **HTTP between the SPA and its session child.** Under the session's base path, `/api/state` supplies the initial snapshot, `/api/document` and `/api/document/diff` render one path, and `/api/search` sweeps content. `/api/document/facts` supplies Git provenance independently of document rendering. Scope and compare target travel as validated request context and never change another client's preferences.
- **One live stream per page.** Pushed updates (document state, chat inventory, conversation events, other workspaces' activity) reach a page over a single `GET /api/hub/live` SSE connection to the hub. The child's own SSE routes are the internal hub↔child protocol (see [Live delivery](#live-delivery)).
- **Per-client watch context.** The Change Overview measures against `base` (merge-base reviewer view) or `last-commit` (`HEAD` working view). `base` resolves in `document/git-base-ref.ts` (`resolveCompareBase`): when the checked-out branch has an open pull request (`document/pull-request-base.ts`, set by the GitHub service), from the merge base of HEAD and GitHub's base commit if it is local (`exact`), else of the local `<remote>/<baseRefName>` (`stale`), else the default order flagged `missing`; without one, `origin/HEAD` → `origin/main` → `origin/master` → `main` → `master`, then staged + unstaged changes against `HEAD`. See "Pull request files and bases from Git" below. `src/shared/watch-context.ts` serializes the client's scope and compare target, and `server/watch-session.ts` selects the corresponding roots and cached repository snapshot independently for each request and each document subscription. Two clients can therefore browse different scopes and comparison lenses through the same child process.
- **Event-fed file indexing.** `server/file-observer.ts` uses native recursive directory subscriptions and a bounded discovery walk, with Chokidar for polling or unsupported platforms. `server/file-index.ts` applies path-specific changes and publishes bounded batches through `WatchSession`; normal edits never trigger a full document scan.
- **WebSocket between SPA and terminal subsystem.** Authenticated by a cookie set on `POST /api/auth`; multiplexed across multiple PTY panes by `terminal/server.ts`.
- **A single Bun binary.** No node, no separate frontend bundler. The same binary runs the hub and every session child, and each child's `Bun.serve` serves the SPA and its API.

## Web Push delivery

The notification path runs independently of the page's brokered live stream:

```text
agent lifecycle --> ChatAdapter --> NotificationFeed
                                         |
                      /api/chat/notifications/events
                                         |
                         HubNotifications coordinator
                                         |
                        encrypted Web Push --> push worker
```

`chat/notifications.ts` tracks identified live occurrences and resolutions.
OpenCode's `notification-lifecycle.ts` correlates native step and compatibility
message records by assistant-message identity; unqualified idle/status frames
do not create completion alerts. Claude's provider attaches execution identity
and resolves cancellation/background state before emitting its notification
outcome. The adapter checks workspace membership, excludes child completion,
and routes child questions to their launching conversation.

`chat/notification-feed.ts` provides bounded replay and an atomic pending-request
snapshot/live handoff. Each lazy agent service owns a feed without starting its
runtime. `MultiAgentChatService` qualifies and merges occurrences. The internal
child route is declared by `server/routes.ts` and is refused through the browser
proxy.

`hub/notifications.ts` holds one notification upstream per interested running
workspace, independent of visible pages. `notification-store.ts` atomically
persists the VAPID keys, device enrollments, cursors, and event/device delivery
journal. Authorization is checked against the enrollment's current hub session
and workspace access before sending. Expiry, bounded retry, known interaction
resolution, and subscription removal are delivery concerns. `push-sender.ts`
uses the MIT-licensed Web Crypto implementation for encryption and VAPID signing.

Pushes wait while the user is looking at Uatu. `hub/presence.ts` defines the
signal and `LiveBroker` owns it: a hub user is *present* while at least one of
their `activity` feed sinks exists. Only a visible session page holds a live
stream subscribed to `activity`; hidden pages release theirs, and the dashboard
never asks for the topic. When the last sink goes, the user is *recent* for 30 s
(`PRESENCE_GRACE_MS`), then *away*. A new broker treats every user as recent for
its first 30 s, so pages reconnecting after a restart are counted first.
Presence is per user across devices. `startHubServer` hands the broker to
`HubNotifications.usePresence`, and a presence change runs a delivery pass.

`attempt()` decides once, before the first send:

| Category | present | recent | away |
|---|---|---|---|
| turn completed | discarded | waits | sent |
| needs answer | held (`heldAt`) | held | sent; a held one is released (`releasedAt`) first |

A held question can be released up to `NOTIFICATION_HOLD_LIMIT_MS` (60 min)
after the event, and its five-minute lifetime counts from the release. A held
delivery stays `pending`, so resolution, gap reconciliation, access loss, and
device or workspace removal discard it as they discard any unsent one. The
child keeps unanswered requests for that hour plus one delivery lifetime (a
question released at the limit still retries for five minutes), in both
`AgentNotificationTracker` and `NotificationFeed`'s pending snapshot, so a late
answer still announces its resolution and a gap snapshot still lists a held
question. The replay ring keeps its five-minute window.

While a page is open, `shell/attention-notice.ts` stands in for pushes about
other workspaces. It reads hub-nav's `activity` reports and raises a notice when
another workspace goes from not awaiting (held for at least 1.5 s, which rules
out the broker's placeholder for a workspace it has not read yet) to awaiting.
The page's first report per workspace is its baseline, and reconnects keep what
the page knew. Open goes to `/s/<ws>/?awaiting=1`. Chat asks its own workspace
through the internal `GET /api/chat/awaiting`, which returns the newest
unanswered request's conversation id or null, then continues as for
`?conversation=`, with the URL rewritten to that id. On null it shows the list
with an "already answered" note. The `activity` summary itself stays four
booleans.

The hub serves `pwa/push-worker.js` at origin scope. It handles push and clicks,
with no fetch handler or offline content cache. `notification-client.js` is a
shared browser module, bundled into the SPA and served directly to hub pages;
its declaration file supplies the TypeScript interface. Hosts inject URLs, and
workspace boot requires the proxy's explicit `uatu-hub` marker before using
`hubUrl()`. Enrollment (the dialog and its trigger) lives in the navigation of the
Hub's Settings page only; the Hub's other pages and a workspace page offer no
trigger and only reconcile an existing enrollment's worker registration
(`reconcileNotifications`). Legacy cleanup preserves active, waiting, and installing push workers.

The 192px and 512px Home Screen icons have opaque white backgrounds and keep
the complete mark inside the maskable safe circle. Regenerate them from the
canonical SVG with `bun run generate:pwa-icons`; use `--check` to validate the
checked-in pixels. `pwa/icons.ts` versions manifest and Apple touch-icon URLs,
and the static session manifest carries the same revision.

Notification URLs carry an agent-qualified `conversation` parameter (or the
notice's `awaiting=1`) through login and document history changes
(`carryNotificationTarget`). Chat opens that exact target or shows its
read error. A matching window is focused without navigating another workspace's
draft. A desktop window too narrow for the split uses a temporary Chat view
that the existing collapse control dismisses; it does not change the stored UI
mode.

## Desktop viewport on tablets

`shell/desktop-viewport.ts` owns the desktop work area's visible rectangle and
safe-area overlap. It measures at boot and on mode changes, then coalesces
visual-viewport resize/scroll and window resize events into animation frames.
The scalar viewport observer is shared with the touch terminal through
`shared/visual-viewport.ts`.

Wide desktop browser layouts fit one fixed shell to that rectangle. Sidebar,
preview, chat, and docked/fullscreen terminal therefore share the available
height, including small hardware-keyboard accessory bars. Safe-area padding
lives on that outer shell, so the desktop composer does not reserve the bottom
inset again. A bottom-docked terminal is temporarily capped while the viewport
is occluded, without changing its persisted size. Xterm refits through its
existing host ResizeObserver.

The narrow desktop layout remains a scrolling stack with a safe-area-aware
sticky preview header. A desktop-layout window resized to phone width while a preview
is open keeps the preview's top in view and offers touch layout with one small,
non-blocking bar (`src/shell/narrow-layout-offer.ts`); a stored desktop choice
suppresses it. Taking the offer switches to touch for the page without storing a
choice (`setUiMode(mode, { persist: false })`), so widening the window, or a
reload, returns to desktop. Native macOS hosting retains its existing titlebar and
frost stacking contract. During pinch zoom, the desktop controller retains the
last normal-scale layout and lets the browser pan it. Switching to touch clears
the desktop measurements and hands sizing back to the touch chat/terminal
controllers; Chat clears its own obsolete overrides immediately on mode change.

Browser regressions inject safe areas and visual-viewport changes and assert
header/composer bounds in Chromium and WebKit. They do not reproduce iPadOS's
native glass or Magic Keyboard accessory UI. Those platform behaviors require
physical-device acceptance in addition to the browser checks.

## Touch layout: insets, screen edges and the split

Touch mode lays out from what the platform reports, never from a device name.
Four pieces own it.

**Insets.** `env(safe-area-inset-*)` appears in two places only, the `:root`
definitions of `--device-safe-*` in `src/styles.css` and in the Hub's page
styles (`shared/inset-discipline.test.ts`). A page can rest below scale 1 (the
iPhone Duo rests at 0.75), where the platform's insets and its 16 point
zoom-on-focus threshold are in screen points and CSS pixels are not.
`shared/zoom-free-text.ts` measures the resting scale and writes
`--rest-scale` and `--zoom-free-text` on the root. The insets are divided by
the first, and every text control's size floor reads the second. Rules read
`--usable-top/right/bottom/left`, which are the device insets plus what
`screen-edges` adds.

**Screen edges.** `shell/screen-edges.ts` is one pure function from viewport,
insets, resting scale and whether the page is an installed app to three
answers, and `shell/screen-edges-stamp.ts` is its one writer:

- Where the tab bar goes (`data-tab-bar` on `<html>`): `bottom`, or a rail
  inside a side inset 72 points or wider. `index.html` stamps the same answer
  before first paint, from a script at the top of `<body>`, because the bundler
  links the stylesheet after the head's script. As a rail the bar takes no
  bottom strip: `tabBarBottomInset()` reports only the bottom inset.
- The corner allowance (`--corner-top`, part of `--usable-top`): 18 points
  where a rounded top corner has no inset over it. iOS reports no radius, so
  the rule in `shared/corner-allowance.ts` is a constant with conditions. It is
  self-contained because the Hub's pages embed its source.
- The status corner (`data-status-corner`, `--surface-top`,
  `--status-corner-width/height`): where a tall top inset holds only a status
  cluster in its right corner, the four surfaces start at `--surface-top`
  and their headers keep the cluster's box free. Overlays keep
  `--usable-top`.
- The screen's values again (`--screen-usable-*`), for a dialog whose element
  is a child of a pane and which opens over the screen: a pane in a split
  sets `--usable-*` to 0 on the sides another pane clears, and Chat's side
  answer and action confirmation take the screen's back.

The same writer marks an installed app with `data-installed` on `<html>`. In
touch mode that makes the root clip, so the body scrolls Preview and the
terminal's transcript and the window never moves: after a fold or an unfold
iOS can stop moving what is fixed with the window's scroll, and the tab bar
then leaves with the document. Code that needs the element that scrolls the
page asks `pageScroller()` in `shared/page-scroller.ts`, never `window`.
- Points again (`--media-viewer-safe-*`), for the media viewer's toolbar and
  caption: they are scaled back by the page's scale, so their rules are in
  points, and `--usable-*` times `--rest-scale` is the inset in points.

**The visible viewport.** `shared/visual-viewport.ts` turns
`window.visualViewport` into screen terms for every consumer (Chat, the
terminal panel, the desktop shell, the media dock, the sheets):
`screenViewport()` gives the visible rectangle, the keyboard's height and
whether the page is magnified, judged from widths so a page resting at 0.75 is
at rest. A keyboard is one height however the platform reports it: the layout
height less the visible height where the keyboard overlays the page, and the
drop from the last unfocused height where the platform shrinks both, with
the root's client height as a floor while a field has focus.
`restLayoutHeight` is the layout height with no keyboard up, and it is what
says which display this is: the split and the screen edges judge by it, so
typing never changes the arrangement, the rail or the corner allowance. While
the keyboard is up in Chat and the transcript would be under 240 px, the
conversation header yields to it (`chatHeaderYields`,
`data-chat-typing-room`), and it returns when the keyboard goes.
Two WebKit faults are absorbed there. A reading that is not a positive
finite size is ignored (`isUsableReading`), and after the layout width changes
a keyboard is believed only while a text field has focus (`mayBeTyping`), and
where the keyboard is known to shorten the window, only while the window is
shortened. The height a viewport has with no keyboard is compared only on a
device with a touch screen (`mayRaiseKeyboard`): a computer's window made
shorter with a field in focus is a shorter window.
`visibleBand()` is for scrolling a control into view: the screen at rest, and
on a zoomed page the part the reader zoomed to, which is where Chat's reveal
puts a question's field.
`shell/scroll-clamp.ts` puts back a window the platform left scrolled past its
document, and the installed app's root is `100lvh` tall so the layout reaches
the screen's bottom edge.

**The split.** `shell/split-layout.ts` is the pure layout: from the usable
area, the tab bar's placement, the stored choice and ratios, the visible
height and the active tab, it returns `off`, `side` or `stacked` and the two
pane rectangles. `shell/split.ts` writes them to `<html>` (`data-split`, the
pane properties), owns the control in the tab bar, the divider and the
reading-position carry, and announces changes through
`onSplitLayoutChange`. A viewport is roomy enough for a split by its size in
points, with the tab bar counted whether or not Chat has hidden it for a
focused input. Preview-bound navigation leaves the active tab alone while
Preview is showing in a pane (`previewShowsBesideActiveTab()`). A navigation
and Find both need Preview on screen at once (`revealPreviewSurface()`), as
Project Search needs Files (`revealFilesSurface()`) and the terminal's new-pane
shortcut needs Terminal (`revealTerminalSurface()`): where the keyboard, open
for the other pane, has hidden the one asked for, that field gives up focus so
the pane is there for the new one, and a change to another tab in that state
shows it the same way. A drag of the divider ends, storing nothing, when the
layout takes the divider away, holds it on a fold or swaps the arrangement
under it. The arrangement is judged with the bar a screen has at rest
(`--tab-bar-height-rest`), not the slim one a keyboard that shortens the
window brings on. The media dock
stays one bar under both panes, its height an input to the layout so the panes
keep their floors above it, and a video's picture stays in Preview while a
pane shows it: the dock holds it while the pane is gone, and
`media/preview.ts` takes it back when Preview is on screen again, in a pane
or on its own tab. Where the platform
reports two segments, the panes take one each and the lower pane of a stack
starts after the hinge (`--split-primary-top`). At rest a hinge with less
than a pane's minimum on either side of it, a short or narrow segment or one
a docked player has taken, leaves one surface (`single: "fold"`): no pane
crosses a hinge. With a keyboard up the panes
are laid out in the visible area and follow it down the page
(`--split-visual-top`), and Files, which has no viewport controller, ends at
the keyboard with them (`--split-primary-bottom`). The viewport reader says
when the keyboard has gone. Focus says only which pane it is for, and that
pane is kept while a keyboard outlasts its field's focus. A surface hidden under
Preview while its find field is typed in (`data-split-primary="hidden"`) is
still the active tab: `chatSurfaceInView()` and the terminal's fit read the
stamp, so Chat is not marked seen and the PTY keeps its grid.

The e2e stand-ins for the iPhone Duo's displays are in
`tests/e2e/foldable-helpers.ts`. Emulation does not reproduce the phone's
resting scale handling, its status cluster or its rotation, so those need the
device.

## Folder tour

`src/` is organized by feature. Three entrypoint files live at the root; everything else is in a folder named after its concern. Files are listed in each folder's `ls` — open the folder when you need a specific name.

```
src/
├── app.ts                SPA entry — DOM queries, init calls, top-level boot
├── cli.ts                CLI entry — dispatches `uatu hub`, and hosts the
│                         session child the hub spawns (internal `serve`):
│                         port probing, Bun.serve assembly, watchdog spawn,
│                         signal handling
├── styles.d.ts           CSS module type declarations
├── index.html, styles.css, assets/   HTML shell + CSS + bundled assets
│                         (logo, PWA icons + manifest,
│                         and `assets/fonts/HackNerdFontMono-Regular.woff2`
│                         — the default face for *every* monospace surface
│                         in the app, surfaced via the shared
│                         `--mono-font-family` CSS variable on `:root`)
│
├── cli/                  CLI domain — argument parsing, usage text, and the
│                         refusal a user-shaped `serve` gets (parse.ts) and
│                         TTY startup output (output.ts);
│                         side-effect-free so the unit suite can import them
├── chat/                 The agent chat surface, shared across agents:
│                         seam types (provider.ts, types.ts), the adapter
│                         coordinator (adapter.ts: the provider handle, the
│                         event pump's one dispatch order, the admission
│                         lane, receipts, live turns, configurations and the
│                         activity signal) over its modules in adapter/:
│                         errors.ts (the errors it throws to callers),
│                         conversation-projection.ts (one conversation's
│                         timeline, the projection store, worker-result
│                         provenance), reversible-history.ts (Undo, Redo,
│                         Revert, Restore), interactions.ts (permission and
│                         question requests, notifications),
│                         background-recovery.ts (background tasks and
│                         wakeups, their recovery cycles and actions),
│                         worker-accounting.ts (subagent spend attributed to
│                         launcher rows), dock.ts (the Dock: the Composer's
│                         pending steers and held messages, the submission
│                         decision) and history-reader.ts (Native history
│                         pages into the displayed conversation), the history
│                         position an older-history page continues from
│                         (history-position.ts), the
│                         multi-agent registry + router (agents.ts — qualified
│                         conversation ids, per-agent status, merged
│                         inventory), client transport + validation, the
│                         timeline renderer, the browser Composer workflow
│                         (composer.ts), its DOM presentation (ui.ts), and
│                         media-viewer.ts (attachments and visuals into
│                         zoom/'s shared viewer, behind the blob:/same-origin
│                         source guard), plus the shared runtime parts: the
│                         lazy service (service.ts), the runtime for agents
│                         found on PATH (path-agent-runtime.ts), child-process
│                         stopping and output capture (managed-process.ts),
│                         the agent-neutral facts each normalizer writes so
│                         image capture knows when a reply's text is final
│                         and its turn has ended (turn-liveness.ts), the
│                         holder for the permission and question requests
│                         an agent waits on through callbacks
│                         (pending-interactions.ts), and the async queue
│                         behind a provider's events() (push-queue.ts).
│                         Agent-specific code lives below the seam, each
│                         stack with a descriptor.ts (the agent's id, name
│                         and declared login, which cli.ts registers and the
│                         Hub's Agent accounts read):
│                         chat/opencode/ (loopback server runtime that
│                         decides the spawned server's generation, and
│                         agent-runtime.ts, its chat-service runtime; v1/ and
│                         v2/ hold one provider + normalization mapper per
│                         OpenCode generation over a shared normalization
│                         core — see "OpenCode generations") and chat/claude/
│                         (its PATH runtime configuration, per-conversation Claude
│                         Agent SDK sessions, native-transcript reader,
│                         transcript index (incremental history reads),
│                         model catalog (control-channel probe, manifest fallback), its own normalization)
├── shell/                App-wide chrome and the appState singleton: boot,
│                         the page's one live stream (live-channel.ts) and
│                         its lifecycle recovery (live.ts), document-state
│                         handling (events.ts), URL/history, follow-mode
│                         capability, connection chip, PWA registration
├── preview/              The right pane — every renderer that mounts HTML
│                         into #preview: rendered / source / diff views,
│                         layout chooser, mermaid, media-zoom (inline zoom
│                         and the viewer wired to preview images and
│                         diagrams, kept across edits of the shown file),
│                         anchors, image/binary fallbacks,
│                         metadata card, code-block decorations
├── zoom/                 Media zoom shared by the preview and chat: the
│                         engine (transform.ts — fit, clamp, anchored zoom,
│                         keep-visible and cover pan bounds, actual pixels;
│                         gestures.ts — pan/pinch/tap state machine over
│                         plain points from Pointer or Touch events;
│                         motion.ts — intents to transforms, arrow-key pan,
│                         commit at rest), the
│                         media descriptor (media.ts), zoom-level
│                         announcements (announce.ts), the inline
│                         controller (inline.ts), and the one shared
│                         fullscreen viewer (viewer.ts). Imports nothing from
│                         preview/, chat/ or shell/ (boundary.test.ts)
├── sidebar/              The left pane — sidebar shell, pane visibility/
│                         sizing, the @pierre/trees-backed Files tree,
│                         Change Overview, Git Log, Files-pane filter
├── terminal/             The full xterm + PTY subsystem: panel chrome,
│                         xterm client, WebSocket server, PTY backend,
│                         cookie/origin auth, persisted pane state
├── server/               HTTP server building blocks (Bun.serve itself is
│                         in cli.ts): routes.ts (single-source-of-truth
│                         route table + shared fetch fallback),
│                         watch-session.ts (live-reload engine), roots.ts
│                         (root resolution + scanning), render-dispatch.ts,
│                         static-files.ts, navigation.ts, port-probe.ts
├── document/             Document + repository git data (not rendering):
│                         metadata parsing, diff fetcher, text/binary
│                         classifier, language detection, compare-base
│                         resolver, and the repository-level git sweep
│                         (changed files, commit log, repo metadata)
├── render/               Source → HTML transformation: markdown
│                         (micromark + GFM + frontmatter), asciidoc
│                         (@asciidoctor/core), sanitization + mermaid markers
├── ignore/               .gitignore + `.uatu.json ignore` engine + the
│                         file's single config loader
├── hub/                  The self-hostable session hub (`uatu hub`): config,
│                         XDG state dir, workspace registry, the
│                         SessionBackend seam + local-process backend,
│                         HTTP/WS reverse proxy, the live broker
│                         (live-broker.ts, live-sse.ts), hub auth (users, signed
│                         cookie, rate limit, CSRF), dashboard pages, server
│                         assembly, process wiring, Agent accounts
│                         (agent-account-*.ts: the machine's agent logins)
├── session-contract/     The private agreement between the Hub and a
│                         workspace session, imported by both and never by
│                         the browser: spawn shape and ready line (spawn.ts),
│                         fd-3 policy bootstrap and readiness proof
│                         (bootstrap.ts), chat-policy signing (policy.ts),
│                         base path, internal paths and path classification
│                         (paths.ts), hop headers (headers.ts), the session
│                         token (token.ts), and the session link (link.ts)
├── watchdog/             Heartbeat-driven hang recovery — spawned sibling
│                         subprocess + forensic dump bundle
├── debug/                Observability — XDG-cache path resolution +
│                         event-counter metrics
├── pwa/                  PWA assets, shared notification enrollment UI,
│                         and the hub's push-only service worker
└── shared/               Cross-cutting helpers: html escape, types,
                          license check, build version
```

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

A session child is relocatable under a path prefix: `--base-path /s/uatu/`,
which the hub passes when it spawns a child, moves the entire HTTP surface — routes, assets, PWA scope, pushState
document URLs, the terminal cookie's `Path` — under the prefix, with `/` as
the byte-for-byte-unchanged default. Server-side, `buildRoutes` prefixes its
static keys and the fetch fallback 404s anything outside the prefix;
client-side, every server-relative URL flows through `appUrl()` in
`src/shared/app-url.ts`, which reads the `<meta name="uatu-base-path">` the
server injects into the shell (`relocateShellHtml` in
`server/navigation.ts`, which also rewrites the HTMLBundle's root-absolute
chunk references). A structural test (`shared/app-url-discipline.test.ts`)
fails any module that builds a root-relative `/api`/`/assets` URL outside
the helper, or a workspace's Hub page (`/s/<id>/`) outside
`hubWorkspaceUrl()` beside it.

The consumer of that relocatability is **the hub** (`uatu hub`, `src/hub/`):
a self-hostable daemon that keeps a workspace registry of absolute folder
paths (stable collision-suffixed slugs; folders are added through a
server-side directory browser or the API — there is no workspaces root;
`backend` field reserved for a future container/VM backend), starts one
loopback-bound session child per workspace through
the `SessionBackend` interface (`hub/backend.ts`: URL on stdout, held stdin
as orphan backstop, SIGTERM), which yields a **session link** for each
running session, and
reverse-proxies HTTP and WebSockets under `/s/<id>/` from a single
TLS-terminating, login-gated port (`hub/proxy.ts`, `hub/auth.ts`,
`hub/server.ts`). Authentication is a server-side session store in the hub's
state dir: login mints an opaque session id (recorded with user, issue time,
and a device label), browsers carry it in the session cookie, native
clients carry the same id as `Authorization: Bearer`, and both transports
resolve through one store lookup — so sign-out and the dashboard's
per-device revocation kill a session everywhere, immediately. The cookie
is `uatu_hub` at the scheme's default port and `uatu_hub_<port>` on any
other port (`hub/auth.ts`). Browsers scope cookies by host, so without the
suffix port-forwarded hubs on one host would share a jar. Login is
required on every interface, loopback included; there is no trusted local
mode. The hub is a trusted intermediary: it authenticates the client and
validates its Origin (bearer requests are exempt — they carry no ambient
credential), then forwards loopback-shaped `Host`/`Origin` headers and
brokers the child's session token server-side — children keep their
localhost security model unchanged and are never network-reachable. A few
session-path routes never reach the child at all: `/api/personal-state` and
`/api/activity-viewed` carry facts about the hub's authenticated user rather
than about the workspace, so the hub answers them itself, behind the same
Origin check as any other session-path write. Live
updates do not go through the proxy; [Live delivery](#live-delivery) covers
them.

What the Hub and a workspace session agree on privately is the **session
contract**, declared once in `src/session-contract/` and imported by both
sides (never by the browser bundle; session code does not import `src/hub/`
for it). It covers the spawn shape (`sessionServeArgv`, stdin/stdout/stderr
as pipes, descriptor 3 as a private socket), the ready line
(`http://127.0.0.1:<port><basePath>?t=<token>`, one formatter and one
parser), exit when stdin closes, the fd-3 policy bootstrap and readiness
proof, chat-policy signing, the headers that cross the hop (the
`x-uatu-hub-*` strip rule, operation receipt, replay resync, page origin),
the `/s/<id>/` base path, and every internal session path. The session
mints its token in the serve assembly (`mintSessionToken`), not in the
document watcher. A backend start yields a **session link**
(`session-contract/link.ts`), and Hub code addresses and trusts a running
session only through it: `link.url()` builds the session URL with the
Hub-held token applied as `t`, `link.requestHeaders()` and
`link.forwardHeaders()` shape the loopback `Host` and `Origin`, and
`link.sign()` signs chat policy while policy trust is ready.
`classifySessionPath(method, suffix)` decides what the Hub does with a
session path from the method and path alone: refuse a per-stream source
with 410, refuse an internal route that only the Hub calls (the readiness
proof and the account-change notice) with 404, forward a discard with a Hub-scoped operation id, sign a policy
action, tap a conversation snapshot, pass media untransformed, or forward.
`src/session-contract/session.integration.test.ts` starts one real session
and checks each of these expectations against it.

The hub also owns Git worktrees: a linked checkout is a child workspace of
the main one it forks from, sharing its Git objects and repository
configuration. `src/hub/worktree-service.ts` composes the service — Git
probes and the coordinator (`worktree-git.ts`), non-force creation
(`worktree-create.ts`), credential-aware fetch (`worktree-fetch.ts`),
deletion preflight and the confirm-stop-fence-recheck-remove sequence
(`worktree-delete.ts`), the rename guard (`worktree-rename-guard.ts`), the
durable intent/provenance journal with restart recovery
(`worktree-journal.ts`), Git-backed reconciliation on open/activity/manual/
periodic cadence (`worktree-reconciler.ts`), and onboarding
(`worktree-registrar.ts`) — and answers every operation through one
session-authenticated JSON family, `worktree-api.ts` at
`/api/hub/worktrees` (`GET ?source=` inventory, `POST
/{fetch,create,open,preflight-delete,delete,register,forget}`), published
like any other hub route with no separate progress poll: each call answers
its own bounded outcome, and a safety refusal is an ordinary `{ok: false,
error}` response rather than a transport failure. `forget` ("Remove from
Uatu") touches no files and, given a workspace id registered to that
repository, reads no Git, so a family whose checkouts were deleted outside
Uatu is still removable:
its worktrees first, then the main workspace. The dashboard learns which
folders are gone from `/api/hub/state`'s `availability: "missing"`, which
covers a top-level workspace as well as a linked worktree; it is read with a
stat rather than Git (only `ENOENT`/`ENOTDIR` mean gone: a folder the Hub
cannot stat is never reported missing), and the short cache of a worktree's Git probe never
outlives its folder, so a deletion shows on the next state read. A workspace
still running when its folder went is offered removal too; `forget` stops it
first. The forget dialog names that state instead of promising files "remain"
(a checkout or a workspace folder, by the dashboard row's own
classification, since the Hub cannot tell a deleted repository from a deleted
docs folder), and it explains
a main workspace's registered worktrees up front rather than offering a
confirmation the Hub would refuse. `src/shell/worktree-dialog.ts`
is the one client for that family — a shadow-DOM dialog embedded both in
the in-workspace switcher (its **+ New** and each Checkouts row's More
actions, `shell/switcher-checkouts.ts`) and the hub dashboard (`hub/pages.ts`), which
decide a row's Delete worktree, Remove from Uatu and Retry refresh by its one
rule, `worktreeRowActions` — and `shell/worktree-live.ts` refreshes an open
register list (the fork menu's `Register worktree…`, the checkouts Git lists
that Uatu has not registered) from the live stream's cursor-free `worktrees`
topic without touching the page's own document or conversation selection. Design rationale (safety
model, provenance, parent credential inheritance) is in
`openspec/changes/archive/2026-09-20-add-git-worktree-workspaces/design.md`.

Creation has four modes: `new-branch`, `existing-local`, `remote-tracking`
and `pull-request` (design D12 of `openspec/changes/add-github-pr-review/`).
A pull request is named by number and by one of the repository's configured
remotes; the Hub never calls GitHub. Inside the repository's fence,
`fetchPullRequestHead` (`worktree-fetch.ts`) fetches `refs/pull/<n>/head`
alone, with the parent's credential policy and the same prompt-free
environment as Fetch remote branches. The fetch writes into an
operation-scoped scratch ref under `refs/uatu/`, which is read back and
deleted; it writes no branch and no `FETCH_HEAD`. A ref the remote does not
publish is `ref-unavailable` (a wrong number, or a remote that is not the pull
request's GitHub repository), and nothing is journaled. The checkout is on
local branch `pr/<n>` (`pullRequestWorktreeBranch` in
`shared/worktree-branches.ts`; the folder follows the usual
`<main>.worktrees/pr-<n>` rule). A new `pr/<n>` is made after the journal
reaches `creating`: first `branch.pr/<n>.remote` and `.merge` (so `git pull`
follows the pull request and the child's detection finds it), then
`git branch --no-track` at the fetched commit, then the ordinary `git worktree
add`. A crash after the upstream is written leaves only configuration. A
crash after the branch leaves a `pr/<n>` with exactly that upstream, which the
retry reuses. An existing `pr/<n>` with exactly that upstream is checked out
as it is, never reset or fast-forwarded, and the result's `pullRequestHead`
lets the client say when it differs. Any other `pr/<n>` is `branch-exists`.
Such a checkout is read-only in practice: its upstream is a pull ref, so
pushes do not reach the fork. A same-repository pull request needs no new
mode. The client runs `fetch`, then checks out the head branch with
`existing-local` when it exists locally, else `remote-tracking` on
`<remote>/<head>`, which keeps it pushable.

Deletion's safety inspection (`inspectRemovalSafety` in `worktree-delete.ts`)
returns the first blocker in a fixed order — identity, Git lock, nested linked
worktree, Git operation markers, then submodules and nested repositories: the
checkout's own `<gitdir>/worktrees/<id>/modules` store, a `.git` at the root of
any untracked or ignored directory entry, and, from `git ls-files --stage` on
every inspection, populated gitlinks and any ancestor directory of a tracked
path or status entry — Git removes a repository nested in tracked content even
without force. A candidate holds a repository if it has a `.git` entry, or, as
a bare repository or administrative directory, a non-directory `HEAD` with
`objects/` and `refs/` directories or with a `commondir`/`gitdir` file; Git
lists an untracked bare repository's files one by one, so this is what keeps
its history from passing as ordinary untracked data. Those candidates are
de-duplicated in linear time, sorted (so the path a refusal names is
deterministic) and checked with at most 32 candidates in flight. The status and index listings run
with a 60-second timeout and the index with a 64 MiB output bound (the
runner's defaults are 10 seconds and 4 MiB). An unreadable status, index or
folder, an exceeded bound, or a path that did not decode as UTF-8 fails closed
as "could not be inspected". Tracked changes, untracked files and ignored files
are not blockers: they come back as a local-data description — per-category
counts and up to `WORKTREE_LOCAL_DATA_SAMPLE_LIMIT` (shared with the contract
parser) sorted checkout-relative samples — plus a SHA-256 fingerprint over a
domain tag, the checkout id and every `XY` status/path entry sorted by path.
Preflight publishes it as `localData`; a delete must echo the fingerprint as
`localDataFingerprint`, and one helper, `localDataRefusal`, re-verifies it at
all three checks under the fence (the fenced re-preflight, the post-stop
recheck, and the final probe immediately before Git), refusing a missing or
stale acknowledgement as `local-data` (a stale one with `retry: refresh`). Nothing is stored between preflight and
delete, and the journal is unchanged. Removal is `git worktree remove` without
force by default; `removalRequiresForce` adds a single `--force` only when the
final, fingerprint-matched data has tracked or untracked entries (Git deletes
ignored files without force), and `buildWorktreeRemoveArguments` refuses any
argument list with more than that one force (`-ff` counts as two), so a lock
is never overridden. The removal runs with its own ten-minute timeout, since
deleting a large ignored `node_modules/` can take far longer than a probe.

### The workspace switcher

The capability is specified in `openspec/changes/add-workspace-switcher/` until that change is archived, and in `openspec/specs/workspace-switcher/` after. The switcher names the checkout the page is *working in* (its files, terminal and agent) in the same words everywhere, and is the way to another checkout. It is offered in a Hub, or with GitHub data; its pull request parts are under "The switcher's pull requests" in Pull request review.

| Piece | Where |
|---|---|
| Faces: the touch tab bar's fifth control `#switcher-button` (outside the tablist, about 1.5 cells; branch glyph, the checkout's name cut in the middle, the attention badge; one line on a short screen) the desktop chip `#hub-control` (hidden on touch), and the collapsed sidebar rail's glyph `#rail-switcher`, which opens the panel beside the rail | `src/shell/switcher.ts`, `src/index.html` |
| The dialog `#hub-menu`: a body-level `role="dialog"` (not a modal `<dialog>`, which would make the worktree fork menu inert; + New mounts that menu inside the panel, within its `aria-modal` boundary), a full-height sheet on touch (two columns on a short screen), a panel under the chip on desktop, its left edge held inside the viewport. Status card (Working in, Start while stopped), one search combobox over the Checkouts listbox (`aria-activedescendant`), footer; the Checkouts section folds away, heading and all, while it has no row and no **+ New** to carry (a search that matches nothing, or a Hub whose only workspace is this plain folder); Escape closes and focus returns to the opener. While it is open the find and terminal shortcuts are held (`holdShortcutsWhile(switcherOpen)` from `src/shared/shortcut-hold.ts`, wired in `app.ts`), so ⌘F, ⇧⌘F and Ctrl+` cannot change the surfaces behind it | `src/shell/switcher.ts` |
| The Hub's part, on a page with the proxy's `uatu-hub` marker and a `/s/<id>/` base path (its Hub URLs built with `hubUrl()`), registered through `registerSwitcherHub` once the Hub answers (a first read that gets no answer, or a 5xx, 408 or 429, is asked again on a backoff, `HUB_PROBE_RETRY_DELAYS_MS`; any other refusal means no Hub): the Hub list and live activity (the attention badge counts each workspace by the state its row shows, `classifyCheckoutState`), the status card's facts and Start, Checkouts rows (two lines, ordered by `checkoutRank`, sharing one `classifyCheckoutState` classifier with `checkoutStateWord`; `<a role="option">` and row wrappers kept as the same DOM nodes and updated in place across refreshes, regrouping and disambiguation by `switcher-checkouts.ts` and `reconcileCheckoutEntries`, with live renders deferred while a pointer press is in flight so a newly inserted heading never swallows release; with more than one repository, `groupCheckouts` puts them in one `role="group"` per repository under a small sticky heading, the current repository first, folders outside any repository last as "Other folders"; without headings, `layoutCheckouts` keeps one list in `checkoutRank` order across the repository and plain folders; repositories sharing a name carry the shortest distinguishing tail of their path in the heading, the whole path in the group's name). One family rule (`checkoutRepositoryKey`: a child's parent, or a top-level Git checkout itself) groups the rows and names the status card's repository; fork eligibility (`createWorktree`) stays separate. A stopped row starts on a plain click or Enter only, so a modified or middle click opens its session URL elsewhere; a missing or conflicting row has no `href`, and a click on a row the Hub no longer lists or now reports unavailable is cancelled (a refresh deferred by the press may leave the old `href` until release). Each row sits in a `role="none"` item; its **More actions for <name>** button (32px, 44px on touch; a Tab stop) is no option, so it lives outside the listbox, which owns only options and repository groups: in the row actions layer after it (`.switcher-row-actions`), in row order, laid over its row's right end after every render and whenever the listbox's size changes (a `ResizeObserver`), and present when `worktreeRowActions` allows anything: Delete worktree, Remove from Uatu (both open the worktree dialog over the switcher, which stays open) and Retry refresh (`retryWorktreeRefresh`, which the dashboard's inline Retry refresh runs too: an authoritative worktree inventory read for linked/conflicting checkouts, then a Hub list read) for a missing or replaced row. The item, its link and its button keep their nodes for as long as the workspace is listed, so an active press, an open menu and focus survive live refreshes; an open row menu follows the facts (`setItems`, keyed by stable item ids) and closes with focus restored inside the switcher if its row is filtered out. A start of the current session keeps the card at `Starting…` until the Hub reports it running (or confirmation times out so recovery stays possible). **+ New** for the current repository opens the worktree menu; both menus are `openWorktreeMenu`'s, mounted in the panel and handed to `onOpen` before they take focus, so the dialog's focus guard already knows its own popup from the page behind; Escape or Tab closes a menu onto its button, a worktree dialog gives focus back to it (or, when its row went, to where the dialog starts focus: `focusSwitcherControl`), and Escape never reaches a surface behind (the Outline or the terminal panel's capture listener, whose Ctrl/⌘+` shortcuts yield to the open switcher as well); the footer holds Hub dashboard and Settings. Sign out stays on the Hub's own pages | `src/shell/hub-nav.ts`, `src/shell/switcher-checkouts.ts`, `src/shell/checkout-model.ts` |
| Pure rules: the spoken name, middle truncation, search matching, arrow-key movement, the start words, the distinguishing path tails | `src/shell/switcher-model.ts` |
| Back from the Hub's pages: a session page remembers where it is (workspace slug and registered folder, path with query and fragment, a label such as `uatu · docs/hub.md`) in `localStorage` under `uatu.hub.return-v1:<base64url user>`, written only while shown (on the Hub's answer, on a stopped registered workspace page via `recordStoppedHubReturn`, after every in-app URL change: each site that pushes or replaces the session URL does so through `setSessionUrl()` (`shell/history.ts`, `preview/anchors.ts`, `chat/ui.ts`, `terminal/client.ts`), which remembers the location after the history call, Back/Forward, `pageshow`, `pagehide`, becoming visible), never as it is hidden, so event order between tabs cannot let a background tab win. The Hub's proxy adds `<meta name="uatu-hub-user">` with that scope and `<meta name="uatu-hub-path">` with the serving folder path to session HTML, pinning the page to its serving registration from HTML serve time so a stale tab whose slug is later reused for another folder never overwrites Back with the replacement. The dashboard, Settings and Add workspace show `← Back to <label>` in one bar pinned to the top of the viewport (a compact pill on desktop, a full-width 44px row at 600px and below; `scroll-padding-top` keeps anchored panes clear of it) only while `/api/hub/state` lists the workspace present at the remembered folder (accepting valid session URLs with or without a trailing slash; a forgotten slug minted again for another folder hides it); `Stopped` when it is, whose session URL already offers Start and reloads onto the same location. The bar reads the state at mount, on a page-cache restore, on a `storage` event for its key and when its tab becomes visible, and the pages announce each of their own reads (`uatu:hub-state`, through `readHubState`: the dashboard's refresh, Add workspace's after a folder change, Settings'), so a stop or removal there, or a location another tab remembers, updates it without a reload; a read that fails (no answer, or an error answer) leaves the bar as the last good read showed it | `src/shell/hub-return.ts`, `src/shared/hub-return.ts`, `src/hub/hub-return.ts`, `src/hub/proxy.ts` |

End to end, `tests/e2e/workspace-switcher.e2e.ts` and `hub-switcher.e2e.ts` drive the switcher through a real Hub at 1440×1000, 390×844 and 844×390, `tests/e2e/worktree-ui.e2e.ts` ("the switcher's row actions") its rows' More actions with real worktrees, and `tests/e2e/hub-return.e2e.ts` the Back control; the shared hit-test and 44px checks are in `tests/e2e/touch-target-helpers.ts`.

The session child is `uatu serve`, and it is no longer a user command. A
user-shaped invocation (`uatu serve`, the removed `watch` alias, a bare
`uatu <path>`) prints the hub bootstrap steps and exits non-zero
(`serveRemovedText` in `cli/parse.ts`). `serve` runs only for the hub's
spawn, whose `--exit-on-stdin-close` marks the supervisor contract, and for
source runs (`bun run src/cli.ts serve …`, detected from the script path in
`Bun.argv[1]`), which the repository's own tests use. `bun run dev` starts a
dev hub (`scripts/dev-hub.ts` with `dev/hub.json`). Operator documentation lives in
`docs/SELF-HOSTING.md`;
the design rationale (single-origin proxy over port-per-session, restart
semantics, trust model) in `openspec/changes/add-uatu-hub/design.md`.

## Live delivery

A page gets pushed updates over exactly one long-lived connection: `GET /api/hub/live`, a server-sent-events stream at the hub origin, authenticated by the hub session like any other hub request. Document state, the chat inventory, conversation events (a subagent transcript is a conversation too), and the activity of the user's other workspaces all ride it as typed envelopes. The wire contract, including frame order and bounds, is `src/shared/live-protocol.ts`. The reasoning is in `openspec/changes/hub-brokered-live-stream/design.md`.

The count is the point. Browsers allow six HTTP/1.1 connections per host, shared by every tab, and `Bun.serve` speaks only HTTP/1.1. When each pane held its own stream, two session tabs with chat open used up the budget and every later request stalled. On the hub side, Bun caps outbound `fetch` at 256 concurrent requests per process, and every proxied stream used to take one. Now a tab costs one connection whatever is open in it, and the hub's connections to a child follow what is watched, not how many tabs watch it.

```mermaid
sequenceDiagram
  participant Tab as Browser tab (shell/live-channel.ts)
  participant Hub as Hub (hub/server.ts, hub/live-broker.ts)
  participant Child as Session child (server/routes.ts)
  Tab->>Hub: GET /api/hub/live (ws, subs: document + inventory)
  Hub-->>Tab: ": open", then event: hello with the stream id
  Hub->>Child: GET base/api/events (first subscriber only)
  Child-->>Hub: event: state (snapshot or patch)
  Hub-->>Tab: event: live, topic document, cursor, data
  Note over Child: a watched file changes
  Child-->>Hub: event: state
  Hub-->>Tab: event: live (to every tab subscribed to the topic)
  Tab->>Hub: POST /api/hub/live/streamId/subscriptions (add conversation)
  Hub->>Child: GET base/api/chat/conversations/id/events
```

- **The stream.** The response writes `: open` at once, then a `hello` event carrying an unguessable stream id, then `live` envelopes `{ ws, topic, key?, cursor, event }`. While idle it sends a `: keepalive` comment every 15 s. The query names the workspace (`ws`), opts into activity (`activity=1`), and lists the initial subscriptions with the cursor each one resumes from (`subs`).
- **Subscription changes.** Selecting a conversation or opening a subagent never opens a connection. The page posts `add` and `remove` operations to `POST /api/hub/live/<streamId>/subscriptions`, which the hub accepts only from the hub session that owns the stream, so one tab can't steer another's. An `add` for a key that is already subscribed replaces it; that is how a topic re-attaches after a resync.
- **Recovery intent.** Conversation additions may carry optional `reconnect: true` with a bounded nonempty cursor when they resume retained browser state, including additions deferred by the stream URL budget. Omitted or false means a fresh attachment; post-history resubscription clears recovery intent even at the same cursor. Other topics cannot carry this flag. The updated endpoint forwards validated intent per attachment, not to every later add on a recovering stream; older Hubs do not guarantee this repair.
- **Caught-up recovery.** Recovery intent does not imply a full snapshot refetch. The broker remembers the last forwarded visual-resync trailer cursor per conversation beyond an upstream replacement. A healthy-head reconnect requests resync only at that remembered cursor; without a matching trailer it receives `ready` without refetch or reprojection. After a Hub restart there is no retained upstream, so child-side recovery applies its visual-metadata gate. The subscription recovery flag is published in Hub API revision 15.
- **Topics.** `document` is keyed by the watch context and carries a baseline snapshot followed by file patches and independent repository updates. The Hub applies patches to a keyed accumulator and materializes a current snapshot for joining or behind clients. The child epoch and predecessor revision protect application ordering independently of Hub transport cursors. Only full snapshots can replace queued document frames; patches retain their order. `inventory` invalidates the chat conversation list, `conversation` carries one conversation's events, and `activity` carries the validated workspace summary. `worktrees` invalidates accessible worktree inventory. `personal` invalidates the authenticated account's worker-dismissal state for the stream's workspace; it carries no marks, account identity or conversation content.
- **Cursors.** `document`, `inventory` and `conversation` have independent opaque replay cursors, advanced only by `data`. A reconnect presents their retained cursors, so a stale conversation cursor never forces a document resync. `activity`, `worktrees` and `personal` have no replay cursor: attachment/reconnect supplies fresh activity summaries, or invalidations prompting authoritative worktree/personal-state reads.
- **Signals.** For upstream-backed subscriptions, `ready` means attached with owed replay written, `resync` requires a fresh snapshot and reattachment, and `unavailable` means upstream failure or child exit with retry while subscribed. For `personal`, `unavailable` instead reports failed or unconfirmed private dismissal persistence—not workspace liveness. There is no personal upstream retry loop; confirmed persistence recovery emits `ready` followed by a fresh data invalidation. Initial personal attachment emits data without requiring `ready`. Topic-scoped signals do not end the stream; private persistence trouble does not block chat or suppress canonical requests.

**Fan-out at the hub.** `hub/live-broker.ts` holds one upstream subscription per (workspace, topic, key). The first interested client stream opens it and every later one shares it. The upstreams are the child's own SSE routes: `/api/events` for document state, `/api/chat/conversations/events` for the inventory, `/api/chat/conversations/<id>/events` for one conversation, and `/api/activity` for the workspace's content-free activity facts (`hub/live-sse.ts` parses them). When the last subscriber leaves, the upstream lingers for 3 s (`LIVE_LINGER_MS`), so a reload or a quick A→B→A switch doesn't churn the child. After that the broker aborts it explicitly, which cancels the request at the child. Each upstream keeps a 256 KB replay buffer (`LIVE_REPLAY_BUFFER_BYTES`). A client cursor inside the buffer replays from the hub; one behind it falls back to the child's own replay, or its resync. An upstream failure sends `unavailable` to each subscriber, leaves every client stream open, and retries with capped backoff while anyone is still subscribed. The `activity` topic is computed per user: the hub merges its own session state (`running`) with each running child's `/api/activity` summary, which the broker subscribes to on its own account rather than on a client's (below). Working includes a live parent turn or independently verified background activity. Providers without the new activity observation retain their existing authoritative background-status behavior.

**Bulk conversation recovery is a bounded commit.** The adapter's validated history and background-worker recovery use `ConversationProjection.recover()` (`src/chat/adapter/conversation-projection.ts`): stage merged rows and provenance hooks against the old view, recheck source/mutation ownership, then synchronously commit the complete projection and replay boundary. `ConversationReplay.prepareBatch()` retains candidate events within 1 MiB minus a 64 KiB reserve, including a 256-byte allowance per event for framing. A fitting batch is delivered in order; an oversized batch emits one existing `conversation-rewritten` resync, with no incremental prefix. A subscriber whose existing backlog cannot accommodate a fitting batch receives resync instead. This is read-only snapshot recovery, not a provider history mutation. The client fetches the complete state and reattaches from its cursor on the same page channel. Equivalent effective rows still refresh private proof/hooks but emit no event or cursor change, so unchanged rereads do not repeat resync. Ordinary updates retain the exact 1 MiB stalled-subscriber limit; replay retention and Hub 64 KiB pacing are unchanged. The regression reproduces child overflow from clustered worker recovery; the exact producer of the observed live interruption remains unproven.

History exclusions and request retirements join the same validated commit. Complete native history replacement uses `replace(items, removals?, admit?)`, staging a fresh map and text reconciler before the final admission check; its required removals and terminal marker share one bounded publication. Native buffered updates are discarded only after successful replacement. Required visibility invalidation is included in the publication decision, not appended afterward. Deliberate remove/reinsert operations retain an ordered reset pair even when the final row looks unchanged: a sparse upsert alone could preserve revoked authority fields in a client's merge. Ordinary equivalent rereads without such a reset remain silent.

**Private invalidation is not shared fan-out.** `hub/live-endpoint.ts` delivers `personal` frames directly to matching authenticated account/workspace subscriptions, outside the shared child-topic broker and replay cache. A committed dismissal change invalidates only that account's clients; each then reads the private authenticated resource. No extra EventSource or per-mark poller is introduced.

**Unresolved is an internal activity fact.** The child reports `working`, `awaiting` and `unresolved`; the public workspace-summary fields do not change. Losing background verification stops counting as verified Working, but unresolved work delays a new finish rather than fabricating one. An epoch armed by observed Working can finish after uncertainty resolves into genuine quiet, without renewed Working. Existing Awaiting policy remains unchanged: attention cancels prior finish eligibility; a later positive Working observation can rearm it. First-seen unresolved/quiet state never arms an epoch. The transient eligibility belongs to the existing workspace activity-watch lifetime; restart, stop, removal and transport-loss handling preserve conservative completion semantics, without another subscription or persistence format.

**`finished` is the hub's own fact.** The child cannot supply it: it is per user, and it is about not having looked. Beside the feeds the broker keeps three marks — the last value each workspace's shared activity upstream delivered, a stamp for the moment that value went from working to quiet, and a per-user stamp for the last acknowledged view of the workspace. A user's `finished` is the composition of those: running, not working, nothing awaiting, and the finish outranking that user's last view. The marks sit at the broker rather than in a feed because a feed is discarded when the user's last page closes, and "switched away, came back later" is exactly the case the fact exists for. The *observation* is the broker's for the same reason: it holds one `activity` attachment per running workspace (`activityWatches`), opened when the session starts and released when it stops, and a feed only reads what that has recorded. An upstream attached per feed, as one was, sees nothing while every page is closed — which is precisely the work the fact is about. The production hub arms watching when it constructs the broker (`watchActivityFromStart`, set by `hub/main.ts`), so every running workspace is watched from the moment the hub starts and every session started later from its start, whether or not any page ever connects: a client that starts a session and drives its chat through the proxy without opening a page still has its finishes recorded. The marks are restored first, so no watch can compose a value before them. Brokers built for tests keep a lazy default, armed by the first activity subscription of their lifetime and never disarmed, so the e2e harness and unit fixtures for other topics open no child stream nobody asked for. A transition is read only between two values the watch delivered, so a page opening onto an already-quiet workspace invents nothing, and `working → awaiting` is not a finish. A stop the hub observes, a return to working, or a workspace leaving the registry forgets the marks. A child that goes unreachable does not: its upstream reports `unavailable` on the first failure of any episode, including a single dropped stream the retry recovers from, so it is recorded as not running instead — nothing resurrects it as live, the marks survive, and the recovered stream's first value has no working predecessor to misread as a finish.

The marks outlive the hub process. `hub/activity-marks.ts` keeps `finishedAt` and `viewedAt` in `activity-marks.json` in the state dir, read once at startup and written back debounced and atomically (temp file, mode, rename) — `hub/personal-state.ts`'s shape and its failure behaviour with it: a missing, truncated or otherwise unreadable file starts the marks empty rather than refusing to serve, and a write that fails degrades them to memory-only instead of taking a live stream down. The last observed value is deliberately not among what is written: after a restart the hub has heard nothing, so the first frame it receives must have no predecessor and cannot be read as a finish. The stamp counter resumes above the highest stamp read back, which is what keeps "the finish outranks that user's last view" meaningful across the restart. A restart stops every session, and that is not the workspace being stopped — so a registered workspace that is merely not running keeps its marks, only a stop the hub actually watched clears them, and marks for a workspace the registry no longer names are dropped when the watches next reconcile. A hub upgrade during a long agent run is exactly when forgetting would be felt.

The clearing signal comes from the page that is looking: `POST /s/<id>/api/activity-viewed`, which the hub answers itself. `shell/hub-nav.ts` posts it when its own workspace reads finished and `chatSurfaceInView()` (`chat/surface-visibility.ts` — a side-effect-free module apart from the chat panel so the switcher does not load the panel's state and storage; read from the attributes on `<html>` so chat and the switcher agree by construction) says the chat is the surface in front — on the activity update that says so, or on the `uatu:chat-surface-active` event chat dispatches when the surface comes forward. An acknowledgement re-derives that one user's feed, on every device they have open; another user watching the same workspace still sees it finished.

**Child routes are internal.** The child's SSE routes are the hub↔child protocol, and the hub does not proxy them. A browser request for `/s/<id>/api/events` or either chat events route gets a non-cached error naming `/api/hub/live`. The child never learns the hub's address and holds no credential for it; the hub reaches the child through the endpoint and token it already brokers.

**One channel in the page.** `shell/live-channel.ts` owns the stream: capped-exponential reconnect, a generation per attempt so events from a superseded stream are dropped, per-topic cursors, and subscription changes. `shell/live.ts` holds that one channel for the page and runs the one lifecycle recovery. A `pageshow`, `visibilitychange`, or `online` wake-up reconnects the stream and runs the reconciliation each consumer registered, in one coalesced pass. A hide (`visibilitychange` to hidden, or `pagehide` whatever `persisted` says) only *suspends* the channel — socket closed, subscriptions and cursors kept, listeners still armed — because iOS fires an unpersisted `pagehide` for a home-screen page it then keeps alive; nothing disposes the channel from a lifecycle event. Each recovery task is bounded (the state fetch has a timeout, and the coalescer releases its in-flight slot after a ceiling) so one hung request cannot swallow every later wake-up. `requestManualRecovery()` is the user's escape hatch behind Chat's interruption-line Reconnect and the shell's connection indicator: the same recovery in place, then a reload if the channel does not confirm live within a bounded window. The consumers keep their own callbacks. `shell/events.ts` handles `document` and confirms the shell's connection indicator once the current generation has applied state. The chat client handles `inventory` and `conversation` and reports topic-scoped trouble as chat-surface status, never as shell status. `shell/hub-nav.ts` shows `activity` in the workspace switcher (`shell/switcher.ts`).

## Request lifecycle

### Media response-writing boundary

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

### Files presentation and ignored visibility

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
- Anything else (a renderer that throws, `EMFILE`, `ENFILE`, `EAGAIN`, `EBUSY`, `EIO`, an unrecognized error) → Routes returns 500 `{ error: "document render failed" }` and logs the document and cause (`documentErrorStatus` in `server/render-dispatch.ts`) → `preview/mount.ts` says the file couldn't be loaded and retries on its bounded schedule (`preview/load-retry.ts`). When the failed load is a reload of the render already on screen (tracked by `preview/presented-render.ts`), that render, its outline and its facts strip stay in place and a header chip says "This file couldn't be reloaded. Retrying…" while retries remain. A reload of a split on screen, or of the pane it fell back to, fetches the other view before mounting, so a failure of either request keeps what is on screen and retries. A split that fell back to one pane is tracked as a single-pane render, and a failed load in that split layout keeps it too. A split on screen covers both views in either orientation and in Single (`rendersCover`), so a layout or view switch during the outage keeps it rather than blanking. Once the schedule is used up the chip stays with a Retry button that makes one new request, as selecting the file again would; the status region announces "Retry is available.", and the chip says "Retrying…" without the button while that request is in flight. The same request runs once on its own when the live stream reconnects after an interruption (`shell/events.ts`). Fragment scrolls after a load (cross-document links, history) run only when that load presented the document. A final 4xx (404 gone, 403 not readable, 415 not viewable) still replaces the render with its notice: the server has said the old content no longer stands.

On the client, `preview/load-retry.ts` classifies each failed load as a `DocumentLoadFailure`: no complete answer (`fetch()` threw, or an OK answer's body stream broke), any 5xx, and a 408 or 429 (a proxy's timeout or rate limit; `Retry-After` is not read) are transient and retried; every other 4xx, and an OK answer whose body does not parse as a document payload, is final. `classifyDocumentResponse` turns a status and body text (or `null` when the body read threw) into a failure; a non-JSON error body (a proxy's HTML page) or a non-OK body that broke mid-read yields no tag, so it is classified by status alone (`mount.ts` reads the body in its own `try` after `fetch()` resolves, so a 404 whose body breaks stays final). `documentFailureMessage` picks the notice; the permission text requires both the 403 and the `document not readable` tag (`DOCUMENT_NOT_READABLE_ERROR` in `shared/document-errors.ts`, imported by both `server/routes.ts` and `load-retry.ts` so the two sides cannot drift), so another 403 gets the generic "select it again" notice.

Pushed updates take a different path. The child emits state events on its internal `/api/events` route, and the hub fans them out to every subscribed page over `/api/hub/live` (see [Live delivery](#live-delivery)).

### Discovery, updates, and recovery

The CLI starts HTTP and prints its existing readiness URL while discovery runs.
State distinguishes `indexing`, `ready`, `recovering`, and `error`; an incomplete
inventory does not prove that a requested document is absent. Direct navigation
can resolve one allowed path without waiting for the rest of the tree.
An unresolved direct link retains its relative destination while indexing is
incomplete or failed; successful recovery opens that destination rather than
an unrelated default. Explicit navigation or enabling Follow cancels the wait.

`server/file-observer.ts` starts observation before its discovery walk. Native
subscriptions cover directory roots and can be shared with nested roots.
Recovery opens fresh coverage before releasing the old observer. A single-file root observes its parent but accepts only
that file. The observer bounds metadata work to 16 concurrent paths, excludes
denied directories before descent, and does not follow symlink entries.
Unsupported recursive watching and explicit polling use Chokidar's normalized
initial events instead. Both backends supply stats to the index and normalize
atomic replacement with a short removal delay. Polling takes each file's and
directory's baseline stat asynchronously, after the watch is registered, so
an edit or a new child that lands first would never be reported. The polling
observer therefore checks every reported file state and every reported
directory once more, a second later: a missed edit is reported then, and a
missed child is handed to Chokidar (`add`), which watches and reports it. A
path found removed is reported removed. A path found to be a symlink, or of the
other type, is reported removed and handed back (`unwatch`, then `add`) to
re-register that path under the watch policy. The watched path itself keeps
its registration because it has no parent subscription to discover a later
replacement. Unwatching a directory does not guarantee that Chokidar closes
every existing descendant poller; the check drops its own descendant state,
not Chokidar's entire subtree. Missed-child handoff validates ancestors below
the configured root, then rechecks the directory's type and identity after
the awaited validation. Stale directory generations and closed observers
discard pending handoffs. The configured root and its ancestors remain trusted;
these metadata checks are not atomic containment for concurrent filesystem
replacement or later content reads. Checks use one-shot timers per reported
state, with at most 16 paths checked concurrently across batches, not
periodic whole-tree rescans. A path
replaced during validation is scheduled for another check.

The index reuses discovery stats but checks live writes again because
Chokidar's poller (`fs.watchFile`) follows links. `document/contained-file.ts`
checks those writes, render, file facts, the diff's worktree side, project
search, unknown-type sniffing, and untracked line counts. A configured
directory root may itself be a symlink. Below it, no path segment may be a
link, and the target must be a regular file. Reads check each component
before opening the normalized path without following a final link. If an
atomic save changed the file's identity, a second walk must match the open
handle before any read. A refusal behaves like a missing file: the index
drops the path, `/api/document` answers a final 404, and search skips the
file. Static fallback serving checks real-path containment separately, which
also allows an in-root directory link.

A native rename notification may name only the temporary source. The observer
coalesces those notifications into a shallow metadata check of the containing
directory, including existing entries that may have been replaced. A single-file
root rechecks only its allowed target. Unchanged subdirectories are not crawled;
ordinary content-change notifications still inspect only the reported path.

`server/file-index.ts` owns each root's path map, directory membership, and
classification queue. Known extensions need no content read; unknown types
use the existing 8 KB sniff with at most eight concurrent classifications.
`newest-document.ts` maintains Follow's catch-up candidate without sorting the
whole corpus per edit. File batches use a 150 ms trailing debounce with a
two-second maximum wait, preserve every affected path, and yield between
256-entry publication chunks. Initial discovery never acts as a Follow edit.

`server/repository-refresh.ts` owns Git refreshes separately. It shares common
work across comparison targets and marks results pending, stale, ready, or
failed. Collection is triggered by file batches and, while document
subscribers exist, by `server/git-observer.ts`. That observer works like VS
Code's Git extension: non-recursive watches on the Git directory, the shared
Git directory of a linked worktree, and the directories holding the current
branch and compare-base refs. It ignores lock and temp files, `objects`,
`FETCH_HEAD` and fsmonitor cookies, and re-resolves its paths when a `HEAD`
moves. A watch root narrower than its repository also gets one recursive
working-tree watch on the repository top level, because edits outside the root
never reach the content watcher. Inside a root, the content watcher forwards
every path it sees (its `raw` event), including the ones its policy excludes,
such as `dist/`, `node_modules`, `.uatu.json` excludes and gitignored paths.
The observer drops `.git` paths and untracked paths the top-level `.gitignore`
matches, and keeps tracked files it matches (`git ls-files --cached --ignored`,
refreshed on index and any `.gitignore` change). The browser never polls for
repository data. In polling mode, or after a watch fails, a collection runs
every 5 s instead, as v0.7.0 always did. Collections start at most
once per 2 s after the first prompt one; Git reads run with
`GIT_OPTIONAL_LOCKS=0`, so collection never rewrites the index it observes. A
result identical to the published one (ignoring Git's wall-clock
`relativeTime`) publishes nothing and keeps its generation, and "stale" is
announced only when a collection is still pending after one second. Those
operations never initiate a document scan. Source and Rendered responses read
fresh bytes and filesystem facts without waiting for Git. The browser enriches
the facts strip through `/api/document/facts`, with one current in-flight
request and revision/generation checks on completion. Commit ages in the Git
Log and the commit preview are rendered in the browser from `committedAtMs`
(`shell/commit-ages.ts`, one ticker, paused while the page is hidden). Diff
mode re-fetches the active diff after a repository update only when that
file's diff inputs moved (`preview/diff-input-key.ts`: `HEAD`, compare base and
target, and the file's change entry). Session shutdown cancels repository Git
subprocesses and prevents subsequent collection steps from starting under the
cancelled operation.

Ignore-policy changes, observation failures, and authenticated explicit
`POST /api/index/recover` requests rebuild affected roots. Replacements collect
a coherent inventory before taking ownership, and current exposure rules apply
to reads while recovery is pending. Policy-file revisions are checked across
matcher loading and watcher readiness: an edit already present in the watcher's
initial baseline still triggers reconciliation rather than waiting for another
edit. Automatic observation recovery has bounded
retries; the UI offers Retry indexing after failure. Browser transport recovery
alone consumes current server state rather than starting another filesystem
walk. There is no periodic document-tree rescan.

`shared/document-updates.ts` supplies the Hub/browser reducer. Per-file revisions
invalidate Source, Rendered, split, Diff, and image representations even when
mtime is unchanged. Snapshots retain the latest eligible edit so a returning
Follow client can catch up once; repository updates cannot replay that edit.
Content-only patches avoid tree path reconciliation. Membership changes use
the tree library's incremental methods, whose internal visible-row projection
may still be rebuilt. Full snapshots and explicit filter changes can reset the
tree. Index watch/stat/directory counters and the Git observer's
`git_observer.events_total` and `git_observer.fallback_total` remain available
to the existing watchdog diagnostics.

The route table that wires both of these requests is declared exactly once, in `src/server/routes.ts` via `buildRoutes({ mode: "prod" | "e2e", ... })`. Both `src/cli.ts` (production) and `tests/e2e/server.ts` (the Playwright harness) call it.

## State lifecycle

The SPA's source of truth is `appState`, a module-level mutable singleton in `src/shell/state.ts`. The `document` topic consumer in `src/shell/events.ts` is the only path that mutates `appState` from pushed events.

State is deliberately split into four lifetimes:

| Lifetime | Examples | Owner / storage |
|---|---|---|
| Child session | watched roots, file index, repository snapshots, live PTYs | `server/watch-session.ts` and `terminal/server.ts`; ends when the child stops |
| Client watch context | scope and compare target used by state, search, navigation, and diff requests and by the `document` topic's key | explicit URL/query context from `shell/watch-context.ts`; never mutates another client |
| Personal workspace state | selected document, Follow, preview mode, compare target, Files filter, last-active PTY id | Hub store keyed by authenticated user + stable workspace id in `hub/personal-state.ts`; local Hub uses identity `local` |
| Client presentation | sidebar and preview geometry, terminal dock/splits/pane attachments, transient visibility | base-path-namespaced browser local/session storage in `shell/presentation-storage.ts`; native macOS window/split geometry remains in `UserDefaults` |

Boot loads child state and personal state together. Explicit document or commit URLs win; otherwise semantic personal state resumes; child defaults are last. Semantic owner mutators PATCH fields through `shell/personal-state.ts`. Presentation state never enters the Hub store, and another browser restores semantics without inheriting this browser's dimensions or pane arrangement. A stale document or PTY reference is cleared independently after the current document index or terminal inventory proves it absent.

Every `appState` field has exactly one owning module: direct assignment (`appState.<field> = …`) is allowed only inside the owner, and every other module mutates through the owner's exported mutator (`setSelectedId()`, `setFilesPaneFilter()`, …). Mutators for persisted preferences own the localStorage write, so assignment and persistence can't drift apart. The contract is enforced by `src/shell/state-ownership.test.ts`, which scans `src/` for out-of-owner assignments.

| Field | Owner |
|---|---|
| `selectedId`, `previewMode` | `shell/selection.ts` |
| `followEnabled` | `shell/follow.ts` (the four follow-mode rules) |
| `roots`, `repositories`, `discovery`, `repositoryFreshness`, `unscopedFingerprint` | `shell/events.ts`; boot adopts a snapshot, live delivery applies ordered patches |
| `scope` | `shell/watch-context.ts` |
| `viewMode`, `wrap` | `preview/view-mode.ts` |
| `viewLayout`, `splitRatio` | `preview/layout.ts` |
| `diffStyle` | `preview/diff.ts` |
| `panes` | `sidebar/panes.ts` (heights fitted by `allocatePaneHeights` in `sidebar/pane-stack.ts` into the DOM only, so the stored heights stay the user's, every expanded pane keeping its header, toolbar and `MIN_PANE_CONTENT_PX`; both resize gestures share one drag, `tradePaneHeight`, that moves only the two panes at the boundary and stores the heights the next fit maps back to the same layout (`requestsForFittedHeights`); touch mode is an accordion whose one expanded pane is its own per-device key, `uatu:touch-expanded-pane`, apart from the desktop collapsed flags and heights; the expanded pane keeps a few rows' height and the stack scrolls when the folded headers leave less) |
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
- **Rule B** (user clicks the Follow toggle — in touch mode it sits in the sidebar header's menu, `#sidebar-menu-toggle` in `src/shell/follow.ts`, whose dot marks Follow on): `followEnabled` flips. Turning on jumps to the newest-mtime document in the current session (images are not candidates).
- **Rule C** (file event + follow on): selection moves to the changed file when the preview can show it — a document, or an image it renders inline (`isFollowableFile` in `src/shared/types.ts`, used by the server's `changedId` nomination in `src/server/file-index.ts` and by the client). Other binaries are ignored. The exception is an image embedded in the document on screen: its change keeps the selection and the embedded image refreshes in place. The embedded images come from the document's rendered payload (`src/preview/embedded-images.ts`), never from the live preview DOM, so the exception holds in Rendered, Source, Diff, and split views; a document shown only as Source or Diff has its rendered payload looked up once per revision for this. What a document embeds is known only for its current revision; until then an image change is held, not guessed (`imageChangeOutcome` in `src/shell/follow-rules.ts` answers select, stay, or defer). `src/shell/image-follow.ts` holds that one decision and settles it when the lookup answers — embedded stays, otherwise, or if the lookup fails or goes unanswered for 10 s, the image is followed — but only while Follow is on and the selection, user activation, Follow switches, and the document's revision are unchanged; any newer file change cancels it. All three selection paths in `events.ts` (incremental patch, full frame, reconcile) apply it through one helper, `followableChange`.
- **Rule D** (file event + follow off): selection unchanged; if the changed file equals the current selection, the preview reloads in place; otherwise just the tree refreshes.

Images in the preview — an opened image or one embedded in a rendered document — that resolve to a watched file carry that file's change revision as a `?revision=` query (`documentRevisionKey`, applied by `src/preview/image-revision.ts` to an `<img>`'s `src`), updated in place on mount and on every applied state update. A browser reuses an already-decoded image for an unchanged URL whatever the cache headers say, so this is what makes a changed image show its new content without re-rendering the document around it; the static-file fallback matches on the path and ignores the query. A `<source>`'s `srcset` carries no revision, so a responsive image whose changed file only a `<source>` names is not refreshed live (the document-watch-index `srcset`/`<picture>` exclusion). An image Follow switched to is an ordinary destination afterwards: reload, workspace-root resume, and Back restore it (`boot.ts`, `history.ts` accept any `isFollowableFile`).

## Chat surface

The chat surface speaks one timeline model for every agent (`src/chat/types.ts`); each agent's provider normalizes its own wire format into it below the seam (`src/chat/provider.ts`). The kinds a conversation can hold:

| Item kind | What it is | Where it shows |
|---|---|---|
| `user_message`, `assistant_message` | The conversation. An `assistant_message` with empty markdown is a usage carrier (`usage:<id>`, one API call's occupancy), never a bubble. Claude Code streams text into a `message:stream:<api-message-id>:<block>` item that the completed block replaces. | Timeline |
| `reasoning` | The model's thinking, or recalled context when `label` is set ("Recalled from memory") | Activity row, groups |
| `tool`, `command`, `file_change` | What the agent did. A running tool carries `elapsedMs` from the agent's progress heartbeat; a shell tool's command is its subject. | Activity rows, groups |
| `permission`, `question` | Interactions the user must answer. A `question` with `source` is a tool-driven dialog or an MCP elicitation, answered through the same operations. The persistent-approval sentence on a permission card is the owning agent's own (`ChatAgent.permissionScopeNote`). | Cards |
| `task_progress` | The agent's todo list, one presentation updated in place | Pinned track |
| `background_task` | A task the agent runs in the background, updated in place from start to settling. Running ones are listed above the composer with a stop control and open for inspection; settled ones are rows. A `foreground` one is the run a typed command launched, listed with the subagents only. | Composer list, drill-down, timeline |
| `context_report` | The agent's own statement of window occupancy (total, max, categories, plan utilization). The meter uses the newest report or usage carrier since the last `context-compacted` notice. A finished native OpenCode step reporting zero tokens hides the reading. | Context meter |
| `context_window` | A limit-only observation, scoped by model and execution `contextKey`, with source and freshness. Replayed and recovered as data, never a row or an occupancy sample. | Context meter |
| `compaction` | Where the agent compacted its context, with before/after figures | Timeline marker |
| `turn_status`, `notice` | A turn's outcome; warnings and errors. A `notice.code` (`rate-limit-*`, `refusal-fallback`) drives the composer's badge. `context-compacted` clears the OpenCode meter until the next usage report and preserves earlier costs. `login-failed` marks a turn that failed on the agent's login and renders with the way to log in; `reauthenticating` is the one item an agent occupies while it signs in again. | Timeline, composer |

**Pending interactions**

OpenCode holds its permission and question requests on its own server, and its providers relay replies and lists to it. An agent that asks through a callback it waits on instead (Claude Code's `canUseTool`, `onElicitation` and `onUserDialog`) leaves the provider to hold the request. `PendingInteractions` (`src/chat/pending-interactions.ts`) does that for any provider. Antigravity's ACP permission requests use it the same way. `await` registers a request, emits `interaction.requested` and resolves with the agent's result. A request settles once: by the user's answer, by its cancellation trigger, or by `abandon(conversationId, reason)`. The trigger is an `AbortSignal` or a subscribe function that returns an unsubscribe. It is observed only after registration, so a trigger that has already fired (an aborted signal, or a subscribe function returning `"cancelled"`) settles the request at once, and that request is never announced. An unanswered end emits `interaction.abandoned` with the card resolved as rejected. An answer emits nothing, because the adapter publishes the resolutions it brokered. A request registered again under the same key (a redelivery) supersedes the original, newest wins: once the new request is announced, the original settles quietly through its own abandoned result and emits nothing, because an abandoned card would reject the id the new request shows. Requests are keyed by conversation, kind and request id, and the holder's operations are serialized: a mutating call that agent code makes back into the holder mid-operation (from a mapper, an unsubscribe or a subscribe function) runs after that operation, before it returns, while reads (`require`, `list`) answer at once from the current state. Replies go through `answer(conversationId, requestId, kind, map)`, which claims the request, calls the agent's mapping inside the operation, and returns a promise for that answer's own outcome; a mapping that refuses the answer leaves the request pending and rejects that promise. When no such request is pending, `require` throws `no pending <kind> <id> for this conversation` and `answer` returns a promise rejected with it (`tryAnswer` reports the same outcome synchronously, for a reply that must know it in the same turn); the adapter's `requirePending` guard runs first. `list(kind)` serves reconnect recovery, every conversation's requests at once. Cards must be plain data (plain objects and arrays of strings, numbers, booleans and null, with no accessors at any depth); registration copies a card while checking it, refuses anything else, and the holder reads only its private copy afterwards. Callers get fresh copies, and `require` and answer mappers get a fresh frozen handle, never the holder's own state. It carries each request's agent-specific detail without reading it. Claude Code's detail is the tool input, its permission suggestions and the answer and rejection mappings, and the Claude Code provider keeps the rest: building the cards, the allow and deny results, the session-scoped "always" filter, and plan approval with its mode switch after the request settles. Cleanup is per session: each session records the registrations it made (by token), and its retirement, end or failure, a revert's close, and workspace shutdown abandon only those, so when two queries for one conversation race, another running query's cards stay answerable. A provider's `events()` stream reads from a `PushQueue` (`src/chat/push-queue.ts`). An aborted subscriber only detaches its reads, so the supervised pump's next subscription keeps every event pushed meanwhile; dispose alone closes the queue. Claude Code's prompt input is one too: `offer` reports whether a read took a value before the queue closed, which is how a revert's replacement, or a prompt during the shutdown grace, is acknowledged only once the SDK has taken it.

**Image-capture liveness**

Image capture needs to know whether a reply's text is final and whether its turn can still create a missing file. Each normalizer answers with agent-neutral, in-process Symbol annotations from `src/chat/turn-liveness.ts`. They survive spreads and are dropped by JSON, so none is on the wire. Shared code (`agents.ts`, `adapter.ts`) reads only these:

- `CHAT_TEXT_SEAL` on a reply: `"ended"` for an explicit text end (OpenCode; Antigravity when the next non-text update or the prompt's end seals a reply), `"completion"` when the reply's `completedAt` seals its text but not its turn (Claude Code text blocks). A reply with neither never treats a completion time as sealing its text.
- `CHAT_TURN` on a reply: a sealable turn token. A `provisional` token (`provisionalTurn()`, Claude Code's and Antigravity's live turns) may be closed by its producer ahead of queued frames, so ordered projection ignores that and waits for the in-order status. An `authoritative` token (`executionEvidence()`, OpenCode 2.x stored execution boundaries and Antigravity's replayed rows) is adopted from stored rows in either direction, and ignored on ordered `apply`. Without a token the reply is live while the conversation streams, unless it has a completion time that is not text-only.
- `CHAT_TURN_CONTINUES` on a failed status that is not a repeat: the failure does not end the turn, so it seals no reply and finalizes no capture. OpenCode writes it on a retryable failed step; on any other status it is ignored. `CHAT_STATUS_REPEAT` on a completed status: it restates one already ordered (a 1.x idle alias), so it neither seals a newer turn's replies nor finalizes their captures; on any other status it is ignored. It scopes visual liveness only: the public status still reaches the adapter's lifecycle handling (live-turn tracking, settlement, held-message delivery), as at base.

The liveness contract is an obligation on each normalizer, checked by its conformance test (`tests/fixtures/liveness-conformance.ts`):

1. Reply facts (the text seal with the `completedAt` it relies on, and the turn token) change only on an item upsert or the item that creates a row, never on a later text update (which may carry only the row's own token object); a producer closes a shared token in place only at a turn boundary (a terminal status or a turn footer). A footer closes only the producer's token, and so snapshot and transcript evidence; the live projection keeps its own frozen copy, which only an ordered terminal status seals, so every agent must emit an ordered terminal status to end a turn for live subscribers.
2. A reply carries one token kind for life: provisional (live producer turns) or authoritative (stored history rows only), never both, and no live item carries an authoritative token. This is a normalizer obligation only; how the adapter handles a reply that mixes kinds is out of contract and unspecified (it keeps base behaviour), and nothing may rely on it.
3. A status is a repeat or a continuation, never both; the repeat flag appears only on a completed status, and the continues flag only on a failed one.

The projection applies these rules after the update coalescer merges a window: within one window a later text update's item is merged over the buffered one by the projection's own sparse rule (`withRetainedReplyFacts` in `turn-liveness.ts`), so facts it carries reach a row that window creates and facts it omits keep the buffered values; an upsert for the row buffered in between is a barrier for reply facts only (text seal, `completedAt`, turn token): the later item still replaces the earlier one as at base, keeping the earlier entry's facts or none. That is the coalescer's whole guarantee; two inherited orderings still depend on the window: consecutive upserts for a row in one window fold together, so a text delta between them sees the later upsert's facts (Claude Code's block start, delta and block stop in one window publish the row already completed), and a later text still merges into the earlier entry across an upsert. Outside the contract the adapter deterministically ignores, never throwing, exactly these: a text update's facts for an existing row; an authoritative token on ordered `apply` input (treated as no token); an open provisional or unannotated row reopening a closed provisional token; a `CHAT_STATUS_REPEAT` flag on any status other than completed (stripped, the status processed normally); and `CHAT_TURN_CONTINUES` on any status other than failed, a completed repeat included (stripped, the status or repeat applies as usual). The flag invalid for a status is dropped first, then the other is evaluated: on `failed` the repeat flag is dropped and `CHAT_TURN_CONTINUES` is honoured (so both flags keep the turn live, the repeat flag alone ends it); on `completed` the continues flag is dropped and the repeat applies; on `interrupted` both are dropped. Mixing token kinds on one reply is not on that list and not accepted either: its handling is unspecified (rule 2). Every other input is within the contract.

The projection in `src/chat/adapter/conversation-projection.ts` is the only place that freezes, copies, seals, preserves or compares tokens: snapshots capture a frozen copy with their text and cursor, ordered terminal statuses replace open rows with closed ones (statuses apply in the order they arrive: under a staged native revert, a flush deferred to a covered history read holds the coalescer's flush chain until the read ends, so the rows queued behind it wait for the read, which covers them, while a status arriving meanwhile goes ahead in a flush of its own (`statusesAhead`), and one already queued behind the flush when its read began goes ahead then; no status waits behind a read or applies after a rewrite that commits later, and a rewrite's discard drops only the waiting rows; once a covered read has committed a replacement or the unstaged view (by replacement or recovery), the older read no longer covers what arrives, so later statuses wait in arrival order behind the rows that arrived first), an open provisional or unannotated row never reopens a closed provisional token at any entry point, and covered-history recovery stages an equal-JSON row only when its turn token appears or changes open/closed state (same kind); a staged row is merged over the projected one (as every sparse merge is, with a token, text seal or `completedAt` written as an explicit undefined counting as absent), so facts it carries (a text seal included) replace the projected ones and facts it omits (such as a text seal seen live) are kept, while a text-seal-only change is returned by that read but not staged. It also derives `CHAT_REPEAT_CONTINUES`, the continuation a repeat leaves on a turn that was still live, as its own state, for a completed status, in the live stream and in the snapshots a reloading client reads. Inherited from base: background reconciliation can end that continuation, since the `background` status reported for a still-running worker is not live. `isVisualTurnLive` reads `CHAT_TURN_CONTINUES` and that continuation, never the repeat flag, so an idle alias after a genuine end does not make the turn live again. The live subscription router keeps a capture it has finished; a later row with open evidence does not reopen it. Capture identity is agent-neutral (`src/chat/visual-identity.ts`): admission is shared per `<agentId>:message:<id>`, and `CHAT_TEXT_BLOCKS` makes a capture relative to its native text block. Stored captures are keyed by hashes of these strings, so a shipped agent's identities never change.

**Composer ownership**

The [Composer](./GLOSSARY.md) workflow lives in `src/chat/composer.ts`.
Its browser-facing interface covers editing, attachment intake, submission,
pending-message actions, side questions and reversible history. Private workflows
own capture/restoration, upload draining, attachment reservations and preview
lifetimes, request identity, action locks, operation-scoped uncertainty, and
history results awaiting a successful refresh. Pending actions capture the
initiating agent's steering eligibility before dispatch, so selecting another
agent cannot change how a late transport failure is classified.

`ui.ts` retains rendering, dialogs, focus, scrolling, keyboard/hold gestures and
conversation selection. Its adapters supply conversation facts, draft storage,
the existing transport and presentation updates. A confirmation carries a
one-shot continuation that rechecks the selected conversation and current target
before dispatch; showing or cancelling the dialog remains presentation work.

There is one authoritative browser conversation projection. The UI installs
snapshots and applies stream events through the existing projection functions,
feeding committed evidence synchronously to Composer. Composer uses that same
projection for response echoes and uncertainty reconciliation; it keeps operation
evidence, not another queue or transcript. Server admission, native delivery,
receipt scope and authentication remain behind the existing transport/provider
seams, with no new route or wire contract.

Draft outcomes remain operation-specific: a refused ordinary send restores its
captured text ahead of newer edits; uncertain admission does not restore a
resendable draft; pending Edit transfers input only after confirmed removal;
successful history restoration replaces that conversation's draft and attachments.
Uploaded server bytes are not deleted when browser previews are released.
`pagehide` flushes draft storage but does not dispose Composer or replay work.

`composer.test.ts` exercises the interface without a DOM using deferred transport
results, committed-event evidence and tracked preview resources. Existing UI and
browser tests retain coverage of presentation, focus, gestures and scroll behavior.

Claude context-window discovery is independent of occupancy. A query asks for
`getContextUsage({ detail: "summary" })` before its first prompt. Prompt delivery
waits at most two seconds; an eligible late answer can correct the window while
the turn runs. The provider rejects replies from superseded query, selection,
or account contexts. It retains bounded `context_window` records for snapshot
recovery, and attaches the same `contextKey` to the usage they describe. A newer
session observation can increase or decrease a limit. Known fallback values are
estimates; unknown model ids have no invented 200k limit. Cached observations
retain their requested selection, resolved model, and known catalog resolution.
Unset and explicit default selections share a cache identity; known alias or
variant changes prevent reuse. A fresh answer or usage naming another model
supersedes the cached default. Transient discovery
failures get bounded retries. Each logical read races its SDK request against
a deadline and invalidation signal, releasing the in-flight slot even if the
SDK never answers. Abandoned replies cannot publish or clear a newer read.
If prompt admission rolls back a staged model, it also restores the previous
window binding and restarts discovery after restoring the live controls.
Turn-end and on-demand reports take over pending discovery. If a current
report cannot confirm a window and work keeps the query alive, discovery
resumes with its remaining summary retry budget, rather than starting over.
Account changes during startup trigger revalidation before delivery within
the same total startup wait budget. Changes after delivery also reset and
restart discovery for queries held by a turn, background work, or wakeups.
`UATU_DEBUG=1` logs the model ids, phase,
source, epoch, and outcome of discovery without prompt or credential payloads.
Catalog walks retain their ownership handle through query cleanup. An obsolete
walk closes its own query but cannot release a replacement's handle or alter
its retry schedule; callers waiting for settled windows follow replacements.
Retry records are pruned against the currently offered selection/resolution
keys before deciding or scheduling a probe. This includes "More models" and
preserves the separate unpinned-default retry. Removed rows and late failures
from an obsolete catalog cannot leave an expired retry reopening probes.

Catalog discoveries advance an agent-scoped revision carried by the existing
inventory stream's optional `catalogs` map. Browsers refresh the changed agent's
banked models and repaint the meter without opening the picker. The Hub retains
the latest inventory payload for joining and reconnecting pages, including
those reusing a lingering upstream. A reopened child upstream starts with no
retained payload, so old catalog revisions cannot cross into its new epoch.
The browser keeps revisions received before initial catalog loading as pending.
Once the catalog is banked, it catches up automatically and acknowledges the
revision only after a successful current refresh. Duplicate in-flight revisions
are coalesced; newer revisions can supersede older reads through `LatestRefresh`.
Matching ticks received during a refresh retain one queued retry if that
attempt fails. Every refresh owns this demand, including reconnect and picker
reads. Success consumes it, and a failed retry needs a new invalidation to run
again; an obsolete read cannot restart work over its replacement.
The paint key
includes limit and provenance, so an unchanged usage item does not hide a
correction. The readout labels estimated and cached limits; with no usable limit
it shows tokens used and explains that the limit is unavailable. Explicit
compaction boundaries and separately reported model capacity keep their own
labels. Neither a summary discovery nor a catalog refresh replaces occupancy.

Conversation status is `idle`, `sending`, `running`, `completed`, `interrupted`, `failed`, plus four named states: `retrying` and `compacting` are live-turn states (the composer offers Cancel, a new prompt is held), `background` means no turn is running but the agent still holds live background work (prompting is possible), and `scheduled` means nothing runs but the agent's session holds future turns it scheduled for itself (prompting is possible; the composer lists the wakeups with a release). `isLiveConversationStatus()` in `types.ts` is the one rule for which statuses are live.

Send stays a labelled submit button while busy for every agent; only the
separate Stop button cancels. There is no Send dropdown, delivery selector or
immediate Queue draft menu action. Tapping Send and desktop Enter steer ordinary
busy text. Touch Enter inserts a newline, Ctrl/Command+Enter steers, and
Option/Alt+Enter queues when the steering choice is available. Legacy saved
delivery defaults are ignored without deleting browser settings.
Submission controls have at least 44px targets and 8px gaps. The compact composer
keeps its inline controls and distinct Send/Stop actions across turn changes.
Raw-touch hit checking suppresses gap taps that a mobile browser might snap
onto a nearby action. Stop remains disabled in place while idle.

Send's accessible name identifies busy delivery and describes hold-to-queue.
Its dedicated fill token keeps white text above 4.5:1 contrast in both themes.
Touch composer and dock actions preserve focus through `mousedown`, not cancelled touch
`pointerdown` for native clicks (which suppresses activation in WebKit). The
explicit hold controller instead owns pointer activation: quick release steers,
release before 500ms steers once, release during the following two-second countdown
cancels, and a 2500ms continuous hold queues once. It
validates draft/configuration/selection/attachment identity and active locks on
every frame and timer, including fixed target geometry, cancels on visibility/blur/capture/drag/Escape, and consumes
the later click. After silent arming, the pointer-transparent envelope appears
104px above Send (bounded by viewport space) and stays fixed while its green fill
rises. It does not move the hit target. Enter/assistive clicks need no hold;
holding Space on focused Send uses the same controller, and message-field
Alt+Enter retains the immediate alternate delivery shortcut. `QueueDiscovery`
shows the device-local learning hint for an eligible ordinary-text draft while
working, then hides it after an accepted hold queues a pending message. Storage
failure falls back to page-local learning; neither helper changes the public
delivery API or owns provider admission.
Touch keeps Attach and the original configuration picker trigger inline, with
real mode/model/effort and `contextReadout` occupancy; context breakdown and
less-used actions remain in header options.

The V2-only `side-generation` capability routes `/btw` through the authenticated,
closed-body `/aside` action to native `session.generate`, outside the admission
lane and shared mutation receipts. The pinned 2.0.29 flow previews context and
makes one model-generation call without executing its advertised tool executor;
installed plugin hooks still run. No prompt, history write, parent interrupt or
background call is substituted. Answers and failed questions remain bounded
page-local state, opened deliberately without completion-time focus theft.
The transcript-edge side notice is separate from composer feedback. Its bounded
visual-viewport reader uses `renderChatMarkdown` and the normal sanitizer, with
local horizontal table/code scrolling and native modal focus/Escape behavior.
Side answers also use normal chat's `decorateFileLinks` and shared item-interaction
wiring, with a current-reader/conversation guard. The file action resolves against
current watched roots, closes the reader before normal preview navigation and
does not return focus over that preview. No separate URL resolver or root-relative
navigation is introduced; external-link sanitization and behavior remain shared.
Concurrent side requests are guarded per conversation; failures preserve newer
drafts exactly, and reconnect never replays inference. V1/Claude and pending
attachments are refused rather than falling through to ordinary admission.

While a revert is
staged, the dock keeps the count-only steer replacement warning visibly above
its entries, rather than announcing it only to assistive technology. Entering
that warning state reveals the dock's top once, including when it was already
scrolled; subsequent updates preserve the reader's own scrolling.
A steer that wakes an idle/interrupted conversation marks admission as
sending/running before releasing the admission lane; clearing the revert
must not drain the held queue before the provider's running event arrives.

**Pending messages are one Dock with two owners** (`opencode-v2-steering`). The
Dock is a conversation's one ordered list of pending messages: steers waiting in
the agent's inbox first, then the queued messages Uatu holds, in submission
order. `src/chat/adapter/dock.ts` owns both halves, the steer lifecycle, held
delivery and immediate steering. The coordinator in `src/chat/adapter.ts` lends
it the admission lane, dispatch, projections, configuration, receipts and
reversible history's paused-delivery predicate, and reports status changes,
dispatch, Stop and conversation removal to it. Removal (deleted, or out of the
workspace) clears the conversation's admission fences, settlement marker and
refusal notices; projection eviction clears nothing, so settlement markers
survive it within a bounded retention. Busy prompts are either queued messages
Uatu holds or, on OpenCode 2.x, steers sent to the native inbox with
`resume: true`. Queued messages deliver in submission order, one per completed
turn, under their frozen model/mode/variant; skills, commands and `/reload`
always take that path. Steers use session configuration at delivery, avoiding
mid-turn retargeting. The Dock tracks pending user steers from inbox
pending/settled/delivery updates and replaces them from `inbox.list` on
attach/reconnect. Only native delivery puts a steer in the transcript. One bound
covers the whole Dock: 20 messages / 256 KiB, with steers listed before the
queued messages.

An agent declaring `immediate-steering` instead of `steering`
(`add-antigravity-chat` D9) has no inbox and no Steer entries. A busy steer goes
straight to `provider.prompt` with `delivery: "steer"` and no configuration,
under the steer admission bound. A provider that knows the outcome at once
answers it there: acceptance puts the user row in, and any rejection other
than `OperationOutcomeUnknownError` is a definite refusal (`SteerRefusedError`,
answered as a 409 `steer-refused` carrying the agent's reason) that publishes
nothing, so the composer restores the draft. A provider that learns the
outcome later (Antigravity, whose steer is confirmed only by its own prompt's
answer) returns a confirmation promise: the Dock answers the client
`awaitingConfirmation` and frees the admission lane at once, and the client
keeps the steer as an unconfirmed draft. When the confirmation settles,
acceptance puts the row in, carrying the request id, which settles the draft;
a refusal upserts the notice `notice:steer-refused:<requestId>` (code
`steer-refused`, the agent's reason as its message), which returns the draft
to the composer; an unknown outcome, and a confirmation that fails, leaves the
draft unconfirmed. An admission
that answers after the steer admission bound goes through the same
settlement. The composer keeps refusals it has seen until the draft they name
is settled, so a refusal before the receipt, or one read from history when
the conversation is shown again, still restores the draft. It also remembers
each request whose row it has seen, so a confirmed steer stays settled
whether its row comes before or after the receipt, and when a reopen's newest
page no longer holds that row. Nothing is ever resent. Removing the
conversation (deleted, or out of the workspace) retires its steers: one not
yet handed to the agent is never sent and answers 404 `conversation not
found`, and an outcome arriving later settles nothing. The provider reports the turn's end once, after the steered
part, so held messages still wait for the carried turn.

Paused held messages reflect dormancy/revert. Pending steers stay paused after
an idle/interrupted/completed transition until a later wake supersedes it.
Settlement identity, not wall time, fences delayed wake acknowledgements.
Cancel never resumes; confirmed or ambiguous Stop application retains dormancy.
One dock-header `Send N paused steers now` action calls `interrupt({resume:true})`
to wake every paused steer. Sending a held message now on a steering agent also
wakes paused steers, explicitly named and confirmed in-app; the rest of a
dormant held queue stays dormant. Claude's `send-now` dispatches the selected
held entry under its frozen configuration while nothing runs. Withdrawing a
steer waits for cancellation settlement because native missing/delivered cancel
also answers 204; delivered produces `steer-already-delivered`/409 and a neutral
notice. A bounded silent timeout resolves through inbox/history evidence.

The dock has sticky delivery counts, leading delivery/Paused badges, plain
timing labels, and an overflow-only bottom fade within a roughly 40%-height
scroll budget. Touch pending-message actions use the approved 32px minimum
height with 8px gaps; batch Send and worker Stop retain 44px minimum heights.
Fine-pointer desktop uses 32px pending and batch actions and 28px worker Stop.
Active/unknown worker Inspect has a 44px minimum height (28px in the wide
fine-pointer desktop layout); settled rows retain compact inspection density
with the existing narrow-width fallback. Accessible
action names quote the message, with silent success and visible focus rings.
Duplicate text and image-only entries gain client-local `pending message N`
discriminators retained while pending across reorder, switches and sibling
removal. Errors and unknown results remain readable; successful send/dock and
automatic-background receipts do not create confirmation notices.
Desktop Enter steers and Alt+Enter queues; no delivery-default setting remains. Undo replacements
steer, with a count-only warning explaining older paused steers deliver together.

Touch work tracks share `#chat-work-dock`, bounded by `--chat-visual-height`
(35%, 25% on tablets; 24% while editing without a software keyboard), with
independent Workers/Pending content scrollers separate from the transcript.
Desktop queue height uses 40% of the measured panel height, not a fixed rem
estimate of the viewport.
Expanded fine-pointer desktop cards instead share the measured remaining space:
the transcript prefers half, bounded to 200–420px. Measured work/action floors
and short-window emergency behavior still take precedence. Comfortable/touch
allocation is unchanged; cards retain independent scrolling and visible headers.
Short visual bands compact the header/composer; keyboard/short-landscape mode
keeps both cards available with compact chrome. The outer surface normally
cannot scroll; only physically insufficient bands allow native scrolling to
keep minimum action targets reachable. Viewport corrections preserve that
exception's reader/focus reveal and reset the offset when it ends.
Hardware-keyboard editing retains the bottom safe inset without doubling it
under a software keyboard. Touch Stop parent with worker records confirms its
scope; detached workers remain running. Expanded work tracks hide the prompt rail so
it cannot cover Stop targets. Transcript anchoring remains with its coordinated
scroll owner; sending a prompt and remote dock growth preserve a paused reader's
anchor rather than requesting latest. Deliberate downward arrival within 48 CSS
pixels of the bottom (including the boundary), or the latest-content control,
resumes timeline following. Upward input still pauses immediately; restoration,
layout clamps and unchanged scroll echoes do not impersonate reader arrival.
Shell output keeps its independent approximately-bottom resumption policy.
Dock growth reserves its final bounded height and reveals the added area over
160ms; reduced motion applies it immediately. Reserving layout avoids racing
animated scroll clamps with prompt echo removal; the coordinated scroll owner
preserves transcript position across the single geometry change.

**History pages and positions.** A provider answers `listMessages` with one bounded page ending at a *history position* (`src/chat/history-position.ts`): the number of timeline rows (OpenCode: messages) before the page, plus a fingerprint of the row ids before it (OpenCode: each message with the rows it yields). A conversation's timeline only grows at its end or updates rows in place, so a position stays valid while the agent works; only a removed, added or replaced row before it (a truncated or replaced transcript, a revert, a part dropped from an earlier message) makes the older-page cursor answer 409, and the client then refreshes. Beside the page the provider hands named conversation-wide facts (`facts.launchers`, `facts.pricedCarriers`, `facts.compactions` (completed-compaction notices, so a price carried from an older page cannot bring back a pre-compaction context reading), `facts.backgroundTasks`, and `facts.item(id)`, a lookup of any visible row); the whole visible timeline crosses the seam only when a read asks for it (`timeline: true`). The adapter asks in these places: the history reader (`src/chat/adapter/history-reader.ts`) for worker evidence, covered replacement, and covered OpenCode 2.x reads while a revert may change which rows are visible; the Dock for background reconciliation; the coordinator for title repair; and worker accounting for accounting reconstruction.

**Claude transcript index.** Claude history is read through `src/chat/claude/transcript-index.ts`, one index per conversation (session or subagent transcript). The index remembers the byte offset it has consumed, an incomplete last line it already read, the file's device, inode, size and times, its first 64 bytes, and the 64 bytes before the offset. A read whose stat shows nothing changed does no I/O; otherwise it parses and normalizes only the bytes after what it holds (8 MiB chunks; a partial last line waits in memory for its newline unless it is already a whole JSON object). It rebuilds from byte 0 when the file shrank, was replaced, changed times at the same size, or no longer begins or continues with the bytes it read, when a staged revert boundary moved, or when model attribution changed. Normalization upserts through an id→position map, so rows keep their first position and positions stay stable. History pages, subagent launcher rows, the reversible turns behind undo/revert, paused crons, and a finished subagent's session timestamps all come from that one pass. A read reflects the file up to the size it found; it never waits for the writer to pause. Concurrent reads share one catch-up. `TranscriptIndexes` retains indexes up to 128 MiB of consumed transcript bytes or 256 indexes, dropping the least recently used first but never the one just read nor the parent a subagent transcript was read for. The bound counts source bytes, not heap.

**Loaded-range refresh.** `readLoadedConversationRange` (`chat/ui.ts`) reads the reader's loaded range once, takes its head read's stream position as the range's, and remembers each row's read position. It then replays the events the page's conversation streams delivered (`ChatEventLog`, `catchUpLoadedRange` in `chat/projection.ts`) up to the live position, skipping events a row's own read already holds, so the view never goes back to an older state. A read without a change fence (every agent but OpenCode 2.x) answers at the cursor taken before its provider read, so its rows may already hold events published while it read; its snapshot then names where it finished (`readThrough`). A text delta between a row's read position and that point cannot be placed without risking appending it twice, so catch-up refuses it and the refresh reads once more. With the stream lost and the server's replay ring still retaining the head's cursor (`headSequence >= replayFloor`), and no read finished past its own position, it installs at the head's position and the subscription's server replay does the same, the projection carrying the per-row positions until it passes them; the cursor it settles at, the head's or one caught up past it, must still reach `replayFloor`: if older-page reads, or a legacy provider publishing during the head read itself, evicted it from the server's replay ring, it retries once on the warmed adapter rather than subscribing from an expired cursor. If neither can bring the range current it installs nothing and the backoff retry runs. Recovery (`recoverSelectedConversation`) coalesces a request that arrives while it runs; after a coalesced `resync` its current read installs nothing and it reads again after its backoff. Another refresh that installs ends recovery only if it started after the latest resync. The log cannot replay a resync, and a visual's resync shares its terminal event's sequence, so event coverage alone would install the head's pending visual metadata. During undo, redo, revert or restore the composer takes resyncs instead of recovery (`Composer.historyResync` in `chat/composer.ts`), and reads once after the rewrite. That refresh answers any resync before it and, once it installs, the rewrite's own resync (ahead of the newest received position) during it. The stream owner places each resync against the newest position the page received for that conversation and generation, the applied view or a received event an open sequence gap holds back, not the applied view alone. Any other resync, such as a finished visual's (at or behind that position, or without a position to compare) during the refresh, goes to recovery when the operation ends, as if it had arrived then, unless the conversation is no longer selected or a reconnect error after a failed refresh already asks for a retry. Recovery starts no read while a history operation is busy, so it never aborts that operation's refresh; the operation's end wakes only a recovery waiting for it, never one in its backoff.

Chat scrolling is tested at three seams: the coordinated scroll owner's
public interface (controlled frames and geometry), the rendered chat UI
(submission and view-state wiring), and browser E2E (real layout and motion).
Shared transcript geometry supplies a coarse item anchor plus an optional
opaque markdown-content key and offset, so growth inside one long message does
not move unchanged text being read. A fine key can identify a UTF-16 character
within a block; current text nodes and Range geometry are resolved afresh so a
paragraph can rewrap without losing the first visible text line. Browsers without
usable caret/Range geometry fall back to the block anchor. Legacy item-only anchors
remain valid; missing or ambiguous content keys fall back to the item rather than guessing
at a repeated paragraph. An appended paragraph can retain its character anchor
when exactly one current region matches the complete old-prefix fingerprint;
rewrites and ambiguous matches still fall back without persisting raw text.
Nested shell viewports keep their independent owners.
Genuine reader movement captures a fresh reading point; correction echoes retain
the previous point so repeated width changes cannot silently select another line.
When a reader is paused and no answer hold or navigation restore is active,
activating a disclosure summary selects its row before layout changes, even
if a passive correction is already queued. A renderer-generated toggle
cannot take that priority.
Native keyboard and accessibility focus navigation remains authoritative; a
focused button alone does not establish a temporary handoff. A focus transition
can place several ancestor scrollports; each retires smooth catch-up only for
its own actual reveal, with range clamps excluded; a following landing within
the bottom padding of a shrunk bottom is a clamp unless it reveals the focused
control the bottom would clip. So is a landing exactly that padding short of an
unchanged bottom the reader was at, while following or while a staged
restoration awaits its render (WebKit moves there without any input). The
observation expires at
the next correction frame or newer reader input.
Request-pill jumps retain their logical target until queued rendering finishes,
then center the current card through the owner without a second native scroll.
Disclosures focus their summary so Tab can reach the request's controls.
Passive same-view snapshots retain that logical
jump for revalidation against the refreshed transcript, not its old DOM target
or animation. Removal, departure and newer reader choices
cancel that one-shot navigation instead of focusing a stale card.
Render-owned loss of request focus may transfer to the replacement card; a
subsequent focus choice invalidates that proof rather than being overwritten.
Reading geometry excludes descendants hidden by closed disclosure groups, even
when content-visibility supplies nonzero placeholder boxes. A closed row's own
summary remains eligible; offscreen retained rows are not discarded merely
because the browser skips their rendering work.
Loaded ordinary assistant messages use normal layout, so already available text
keeps real geometry as it enters the viewport. Activity rows/groups retain
content-visibility skipping, and closed tool bodies remain deferred. There is no
scripted nearby-row warmup or size cache. This trades some initial layout work
for stable long-history text; browser regressions measure body readiness and
same-word offsets, not physical-device pixel paint.
For a freshly installed parent or child view without a saved reading anchor,
the UI renders the transcript before letting its existing scroll owner perform
initial instant placement on the following animation frame. This avoids the
observed startup rollback after same-frame placement; it is one cancellable
placement, not a retry. Hiding cancels queued work without discarding the
same view's unconsumed instant placement. Reopening or replacing its snapshot
uses current geometry. Departure and newer reader input clear that intent.
The owner stages navigation restoration until an actual transcript render.
Its existing input classification makes newer reader choices, including Latest,
supersede that restoration; layout-only callbacks cannot manufacture a choice.
Departure captures reading state under the displayed projection's conversation
ID, falling back to the outgoing selection only while no projection is installed.
Creation retains that selection locally before publishing the incoming ID for
inventory reconciliation, so a pending outgoing snapshot also keeps its own state.
Durable capture prefers pending placement over incidental live geometry and
preserves the original reading intent beneath a temporary answer hold. UI keeps
per-view identity and storage, not a second pending-placement state machine.
After answer blur, passive same-view snapshots preserve the live reading position
and retain the separate durable anchor for later departure; cancelling snapshot
work is not itself a request to return to that earlier anchor.
Empty loading renders retain placement through hide/reopen, resize and departure
before a read completes. Header Back and browser Back share the finishing capture
path. Legacy stored anchors retain their shape; a finite-offset variant preserves
unanchored pauses without confusing them with following.
Saved reading-anchor restoration and ordinary updates keep their same-frame
render/correction transaction; focused answer holds retain their existing owner.
When browser hit testing is usable, geometry resolves the first viewport row,
the retained row and any explicitly activated row directly instead of measuring
all loaded history. Unavailable or unusable hit testing retains the full-scan
fallback; Markdown and character anchors use the same geometry in either path.
Following measures only scroll extents, not transcript items or markdown blocks.
Native history scrolling classifies movement from extents before taking at most
one semantic measurement for that event. Continuous upward touch movement captures
pause intent once per owned gesture phase; actual native scroll events still
refresh the reading point. New layout work, corrections, direction changes and
renewed gestures invalidate that reuse, so it cannot suppress a new interruption.
Following uses bounded, interruptible movement rather than repeatedly restarting
native smooth scrolling. Reduced motion disables animation; initial presentation
and saved-position restoration are direct. Each conversation/task view retains
its own reading anchor and follow intent within the client session.
Native bottom settling remains browser-owned: follow frames do not clamp an
elastic excursion or round an idle subpixel arrival to the exact bottom.
Rebound alone does not pause following; deliberate upward input still does.
Initial placement, control reveals and requested instant placement remain direct.

Run the focused unit/UI and browser checks with:

```sh
bun test src/chat/anchor.test.ts src/chat/coordinated-scroll.test.ts \
  src/chat/ui.test.ts src/chat/shell-output.test.ts src/chat/shell-output-window.test.ts
bun run test:e2e:perf -- tests/e2e/chat-scroll-contract.e2e.ts \
  tests/e2e/chat-history-scroll.e2e.ts tests/e2e/chat-follow-stability.e2e.ts \
  tests/e2e/chat-sync-scroll.e2e.ts tests/e2e/chat-text-preparation.e2e.ts
```

The contract suite measures actual intermediate positions,
monotonic following, live catch-up after the last layout update against a loose
guard, and reading-anchor drift within 2px. The 300ms catch-up limit is enforced
on controlled frame clocks in `coordinated-scroll.test.ts` and
`shell-output.test.ts`, because live rAF samples include renderer scheduling
jitter. The existing stability
suites additionally guard the single automatic position writer per frame and
layout-work budgets. Tests tagged `@perf` run in the existing isolated CI perf
project; frame traces and failure diagnostics are attached to the test report.
Control-handoff tests make preparatory navigation explicit before recording the
reading-position baseline, so revealing an offscreen control is not mistaken for
movement caused by the handoff itself.
Synthetic fixtures make regression checks repeatable without paid model calls;
read-only real-session inspection is supplementary, not a deterministic CI
guarantee or proof about every device's frame rate.
History-work cases bound row measurements in real browser layout; synthetic touch
and elastic-position tests do not reproduce physical iPhone Safari inertia.

A Claude Code conversation's session lifetime (`src/chat/claude/provider.ts`) follows the work, not the first result: the SDK session is retired on a turn's result only when no accepted prompt is pending, no unprompted follow-up is in flight, and the background set (`background_tasks_changed`, ambient tasks excluded) is empty. While the set is non-empty the conversation reports `background`. When a backgrounded task settles the CLI starts a follow-up turn by itself (see the D9 spike in the change's design notes); the provider reports that turn as running and completed like any other. A set that empties with no follow-up returns the conversation to idle after a short grace window. Scheduled wakeups from `ScheduleWakeup`, `CronCreate`, and `/loop` hold the session the same way. The SDK sends no stream message for them, so the provider registers a `Stop` hook and level-sets the session's wakeups from its `session_crons`. The hook fires before the turn's `result`, so the set is current when retirement is decided. A result with wakeups pending and no background work reports `scheduled`. With both, `background` wins. A fired wakeup's turn reaches the host only as a `UserPromptSubmit` hook, with no `user` message on the stream, so the provider mints that turn's opening `user_message` itself, with `origin: "wakeup"`. It attributes the turn by the hook's `source`, or by the prompt matching a pending wakeup while no accepted prompt is outstanding. A cron missing from the next `Stop` fired if a turn was attributed to it. Otherwise the agent cancelled it. Resuming a session makes the CLI rebuild its `CronCreate` crons from the transcript, while a `ScheduleWakeup` never outlives its process. So when the stream ends or the workspace shuts down, a pending `ScheduleWakeup` is marked lost and a `CronCreate` cron paused. The provider tells them apart by the `CronCreate` result's `id` and the `ScheduleWakeup` call's prompt. The provider enforces a cancel itself, because the SDK has no call that deletes a cron. Cancelled ids live per conversation in its durable state, never hold a session, and have their fires answered with `decision: "block"` at the `UserPromptSubmit` hook. The `init`, `informational`, and `result` frames a blocked fire produces are swallowed. The per-wakeup cancel is `POST /api/chat/conversations/:id/wakeups/:wakeupId/cancel`. Release, `POST /api/chat/conversations/:id/release`, cancels every wakeup and retires the session. A conversation opened without a live session lists its paused crons, derived from the transcript by `transcriptCrons()` in `src/chat/claude/transcript.ts`: `CronCreate` results minus `CronDelete`d ids, fired or lapsed one-shots, and crons past the 7-day expiry. Nothing starts a session to keep a schedule running. Conversation titles follow the transcript's own entries: a user rename (`custom-title`) outranks Claude Code's generated title (`ai-title`), which outranks the first prompt.

A subagent run is a conversation in its own right (`sub:<parentSessionId>:<agentId>`), reached as a child of its launcher through the shared drill-down, and it is live while it runs. The query asks Claude Code to forward subagent text and thinking (`forwardSubagentText`), and the provider routes every frame tagged `parent_tool_use_id` to that run's child rather than to the parent: normalized untagged, with the child's *own* event memory, which is what keeps the item ids (`message:<uuid>`, `tool:<toolUseId>`) identical to the ones the stored `agent-<id>.jsonl` replays — so a projection filled from the file and then fed live frames upserts the same rows instead of doubling them. The run is known from its start edge, before the CLI has written a line of its transcript, because an agent task's `task_id` *is* its agent id. The parent keeps only the launching row and its attribution.

Claude Code also forks agent runs that no Agent call launched: a skill the model runs as a fork of itself (`/code-review` is the one seen doing so), and the run a typed command such as `/code-review` starts. Which CLI is speaking decides what Uatu sees of them. Uatu drives the `claude` its runtime discovers on `PATH` (`chat/claude/runtime.ts`; the provider hands it to the SDK as `pathToClaudeCodeExecutable`), not the CLI bundled in the SDK package, and the two differ in exactly this area: the bundled one (2.1.261 when the change's spike ran) named a skill fork only in its ending tool result and did not expand a typed command at all, while the one on `PATH` (2.1.280 when probed) announces both with a `task_started` at their start — so a probe run with the SDK's defaults observes a different CLI from the one users have. That CLI marks both runs `ambient: true`, the flag it also puts on housekeeping, and `startsAgentRun` treats an ambient `local_agent` task as a run all the same: a census of 141 recorded runs found every run without a launching Agent call to be a fork or a typed command, and no housekeeping run under `subagents/` at all, so hiding ambient agent runs hid only work the user had started. Other ambient tasks (a monitor, a watcher) are still housekeeping. The flag keeps its one real meaning, that the run is not background work: an ambient run is remembered apart from the background set (`memory.ambientRuns`), so it never reaches the `background` status or the composer's list. A forked skill's start edge carries its Skill tool use as `tool_use_id` and its agent id as `task_id`, so the child opens then, the Skill row gains its `childConversationId` at that moment, and the fork's tagged frames route live exactly as a subagent's do; the subagents track names it from its launching row (`Skill · <name>`) and opens it from the start.

The provider still buffers, for a CLI that names a fork only when it ends, as the bundled one did. There a fork's frames stream under the Skill tool use from the first moment with no id to open, and minting a provisional one would mean renaming the conversation a drill-down had subscribed to. A tagged frame whose run is not yet known is therefore held against its tool use (`forkBuffers`, bounded both in waiting tool uses and in frames per tool use, with stream deltas never held — the complete frame that follows says the same thing) and still falls through to the parent's normalizer, which is what keeps the fork's tool activity visible in the timeline while it runs. When a start edge or a result carrying `status: "forked"` with an `agentId` finally names the run, the child opens running, the buffer replays into it in arrival order through the same normalizer and the same child memory as a live frame would use, and anything later routes straight through — so the transcript is *complete* the first moment it can be read, rather than starting at the end. Until then the subagents track names the fork from its launching row, carrying the latest tool activity in the parent timeline as its progress note (attributed positionally, because nothing in a tool row says which run produced it), and offers it as an open button only once the run is named. A fork named at its start leaves the parent no such activity to borrow: its rows are in its own transcript.

The run a typed command starts has no launching step at all: its `task_started` names no tool use, and none of its work streams — the review reaches the stream only as the command's output, when it ends. Its child is still opened at the start edge, keyed in the provider's run map by `task:<taskId>` (`runKey`) instead of a tool use id, a shape no tool use id takes, so no tagged frame can be routed to it by accident. With no Skill row to speak for the run, the normalizer gives it a row of its own: a `background_task` item with `foreground: true` and the child id, running from the start edge to the notification. The subagents track lists that row, named by the command, and opens it; the composer's background list and the timeline's settled-task rows skip it, because the run belongs to the turn that ran it rather than to background work, and the command's output is the timeline's record of it. A run that has not reported its end by the command's result never will, so the result (or the session ending) settles it as stopped; and since the store keeps no record of the row, the adapter carries its live copy into a snapshot, so a page opening mid-command still lists the run. The output itself arrives as an `assistant` frame whose model is `<synthetic>` and which carries a top-level `local_command_source`. It renders as the message it is, but it is no model turn: it sets no conversation model and no usage figure, since its zeroed usage, as a carrier, would read as an empty context window. On reopen the store's only record of that output is a `system` record with `subtype: "local_command"`, which the transcript reader admits beside the compaction boundary; its `<local-command-stdout>` content renders under the same `message:<uuid>` id the live frame used, so the live row and the reopened one are the same row.

Running background work is inspectable, not merely stoppable. The query asks for model-written progress summaries (`agentProgressSummaries`, ~30 s per running agent task — a small fork whose cost buys a line that says what the agent is doing), and the task's row carries what the CLI's edges and the launching tool result report about it: subagent type, prompt, cumulative tokens and tool uses, output file, child id. Selecting a running row opens `chat/task-inspection.ts` in the drill-down chrome. An agent task shows a header strip — progress note, elapsed clock, usage, Stop — over its live child transcript. A shell task, which reports no progress at all, shows the same strip over an output pane fed by `GET /api/chat/conversations/:id/tasks/:taskId/output`: a bounded tail re-read every couple of seconds while the task runs, following the end only while the reader is at it. The client names only the task id — the child reads solely the path the agent itself reported for that task, and refuses anything that does not resolve to `…/tasks/<taskId>.output`.

A run that streams nothing is followed from its transcript on disk. Claude Code writes every forked run's `agent-<id>.jsonl` as the run works (it appears within about a second and a half and grows with each record), and a `sub:` child's snapshot is already read from that file, so following it needs no new server path. While a drill-down is open on a run that is still running and whose stream has carried no record or text for about two seconds, `SilentRunFollower` (`chat/task-inspection.ts`) re-reads the child's snapshot every couple of seconds, and `refreshFromSnapshot` (`chat/projection.ts`) folds each page into the open projection in place: the page's items win where both hold one, older items the reader paged in stay, a page older than what the live stream has already applied is refused, and an identical read repaints nothing. A live record puts the clock back to a full quiet period — a status change does not, since it is not the run speaking — so a run that streams never trips it; one rule covers the typed command, which never streams, and is a harmless fallback for any run whose stream stalls. The settle needs care, because a silent run's last records (its closing thought, then the review itself) reach an open view only through a read made after it. A run that settles after speaking on its stream ends the follow, since its last word came that way; one that settles silent gets a read at once and one more a refresh period later, a bounded guard against a transcript flushed just behind the announcement. After that a settled run is never polled, and a hidden page defers a read rather than spending it. Tailing the file in the provider and emitting its records as events would be more machinery for a view only an open drill-down needs, with no gain over a snapshot that already dedupes by item id.

What each agent's SDK declares that the timeline does not handle is recorded, not guessed: `bun run coverage:agents` (`scripts/agent-coverage.ts`) reads the installed SDKs' declaration files and runs every message type, block or part type, and tool name through the normalizers above and `describeToolDetail` (`src/chat/tool-detail.ts`), rendering the body of the [Agent SDK coverage dashboard](https://github.com/tjakobsson/uatu/issues/480), which `.github/workflows/agent-coverage.yml` publishes after every push to `main`. A hidden marker in that body records the published vocabulary, so the next run can comment on what a bump added or removed; nothing is committed. The normalizers report what they skip so the probe can observe it: an unrecognized event (`chat.event.unrecognized.<type>`, a Claude system subtype as `system.<subtype>`) and an unread content block or part inside a recognized event (`skippedBlocks`, counted as `chat.block.unrecognized.<type>`). The hand-kept inputs are the annotations modules `src/chat/claude/sdk-coverage.ts` and `src/chat/opencode/sdk-coverage.ts` (ignore reasons, behavior-missing flags, Claude tool wire names). `scripts/agent-coverage.test.ts` builds both reports from the installed SDKs, so a dependency bump fails CI only when an axis can no longer be read or an annotation goes stale, never because a version moved.

### Agent runtimes

Each registered agent is one `LazyChatService` (`src/chat/service.ts`) over that agent's `AgentRuntime`, passed explicitly with the agent's name. `registeredChatAgents()` (`src/chat/registered-agents.ts`, which `cli.ts` registers) lists OpenCode, Claude Code and Antigravity in picker order, the first being the server default, each with its descriptor (`ChatAgentDescriptor`: id, name and declared `login: { command, hubManaged }`), one constant in the agent's own folder (`src/chat/opencode/descriptor.ts`, `src/chat/claude/descriptor.ts`, `src/chat/antigravity/descriptor.ts`). Antigravity's login is `agy`'s own and not Hub-managed. The descriptor reaches the browser on every conversation summary and in the agent's chat status whatever its availability, so login guidance is known before the agent starts. The service knows no agent: it starts the runtime only for conversation-scoped work, builds the adapter once the runtime reports ready, and probes the provider with `listModels()` before trusting it. The two messages it writes itself name the owning agent: "<name> is restarting; chat will retry." when a ready runtime has no provider to give, and "The installed <name> version is not compatible with chat." when the provider fails that probe.

There are two runtime kinds:

- **A long-lived server.** OpenCode's `OpenCodeService` spawns and health-probes `opencode serve`; `openCodeAgentRuntime` (`src/chat/opencode/agent-runtime.ts`) holds its options and builds the provider for the generation the server answered with (see "OpenCode generations").
- **An executable found on `PATH`, with no idle process.** `PathAgentRuntime` (`src/chat/path-agent-runtime.ts`) is configured by a binary name, a display name, probe arguments (`--version` by default), a version parser and, optionally, message overrides. Availability is executable discovery (`executable.ts`; the first match is probed, the rest are reported as shadowed in diagnostics) and one coalesced probe. The probe answers within 10 s of starting its child: a child still running then is sent SIGKILL and reported as a timeout, and output pipes a descendant still holds open are released, keeping what was read (the first 16 KiB of each, through `BoundedTextCapture`'s start retention, so the version line survives a long answer); a child that had already exited keeps its exit code. The probe runs as a process-group leader, and once it has answered its group is ended in the background (SIGTERM, a 500 ms grace, SIGKILL), so no helper it started outlives it. Its states are idle, starting, ready and unavailable (not installed or failed to start), with `endpoint: null` in diagnostics. `restart()` waits for a probe in flight, then probes again. Claude Code's `ClaudeRuntime` (`src/chat/claude/runtime.ts`) and Antigravity's `AntigravityRuntime` (`src/chat/antigravity/runtime.ts`, `agy --version`) are its configurations, and `pathAgentRuntime(runtime, createProvider)` turns one into an `AgentRuntime` whose provider gets the executable the probe found. The Hub's Agent accounts use `ClaudeRuntime` directly.

A runtime that owns a long-lived child process (OpenCode's server, a per-conversation stdio child) stops it through `ManagedProcess` (`src/chat/managed-process.ts`): SIGTERM to the child's process group (the child itself on Windows), a grace period, then SIGKILL, joined by every caller. By default the child itself decides: SIGKILL follows only if it is still running after the grace, and termination finishes once its captured stderr has drained. That is OpenCode's mode. A per-conversation stdio child that starts its own workers opts into `escalation: "group"`: SIGKILL goes to the whole group if any member is still alive after the grace, even once the child has exited, and the waits for its exit and for the capture are each bounded by the grace, so termination ends within three grace periods; a capture still open then is released (`BoundedTextCapture.release()` cancels its read, freeing the pipe and keeping what it collected). Group escalation is POSIX-only: on Windows both modes signal only the direct child, as today. `BoundedTextCapture` keeps the last bytes of a stream for diagnostics and takes an optional scrubber; OpenCode's redacts its server password, both literally and in its Basic credential form. Spawning stays with each runtime, so stdio choices are its own: OpenCode ignores stdin, and a stdio child may pipe it. The version probe `PathAgentRuntime` runs (Claude Code's included) is not one of these: it SIGKILLs its own short-lived child directly 10 s after starting it and answers then, releasing output pipes a descendant still holds (`add-antigravity-chat` gives the probe this hard answer deadline).

### Antigravity over ACP

Antigravity (`src/chat/antigravity/`) speaks the Agent Client Protocol v1 to the installed `agy` (`agy acp`) through `@agentclientprotocol/sdk`. `connection.ts` owns one process and its connection: the client advertises no file-system or terminal capability, `session/update` is registered with a raw parser so the normalizer sees kinds the SDK does not know (and counts them), and `session/request_permission` goes to the provider. `AcpProcess.spawn()` hands the process to its owner before `initialize` answers; the provider keeps it until `settled`, after the process and its process group are gone, so `dispose()` ends a child stuck in `initialize` or `session/list`, and a leader that exits on its own has its group reaped through `ManagedProcess` group escalation. Closing ends stdin first (agy leaves within about 200 ms), then escalates; `STDIN_CLOSE_GRACE_MS` plus three `TERM_GRACE_MS` stay under the Hub's `SIGTERM_GRACE_MS`, which a test holds.

`provider.ts` runs one process per live conversation (a turn running, a permission open, or a history read or prompt being prepared, counted as holds) and releases it after five idle minutes; listing uses a short-lived process. Every call agy must answer before a turn can run (`initialize`, `session/list`, `session/new`, `session/load`, and the model, thinking-level and mode changes) has the provider's setup deadline; a change left unanswered retires the conversation's process, so the next submission or Stop starts afresh. Before every `session/load` the id needs positive evidence from a fresh `session/list`, since agy answers a load of an unknown id and fails the next prompt; the listing follows agy's cursors to the end within the listing deadline, a listing that cannot finish fails as unavailable rather than vouching for anything, and a finished listing evicts cached ids it no longer holds, apart from sessions created here that agy does not list yet. History is a per-conversation store: `session/load` replay is collected into its own buffer and committed only when the load succeeds, then `transcript.ts` adds what replay omits from agy's transcript (`~/.gemini/antigravity-cli/brain/<id>/.system_generated/logs/transcript.jsonl`, read-only, at most 16 MiB read through one handle): for each user turn whose words match the request agy recorded (and, once words prove the transcript, each image-only turn recorded without words at the same position; a conversation of image-only turns matches a transcript whose requests are all wordless, as many and at the same positions), file-read output and denials matched by tool order, and a usage carrier; a turn without that identity keeps its replayed rows. Any transcript it cannot vouch for leaves replay as it is. A -32000 (login missing) from `session/new`, or from a read with no transcript, is `AgentLoginRequiredError` (`src/chat/provider.ts`), which the route answers as a 409 `agent-login-required` with how to log in, and the picker then rereads the agent's status so its login notice shows. When a load fails with agy's -32000, a listed conversation is read from the transcript alone; without one the read fails and the login notice stands. While the login is missing every read is the transcript alone: between turns it replaces the store and releases the process, so a read after the login returns loads afresh; during a turn it is built beside the store, so the turn's own rows keep streaming. The store is no copy of uatu's own: releasing a conversation's process drops it, and the next read loads again. Live updates extend the same store, which history pages serve.

Ids are positional because agy sends none: the k-th user message is `<session>.u<k>`, replies and thoughts after it `<session>.a<k>.<j>` and `.r<k>.<j>`, tools are agy's tool call ids, and visual capture identities are `antigravity:message:<id>`. A live turn shares one provisional turn token, closed at its end; replay rows carry closed authoritative tokens and sealed text. A steer is a further `session/prompt` in the running turn (`immediate-steering`): only the steer's own answer is evidence about it, because agy ends the earlier prompt with an ordinary `end_turn`. The provider answers a steer at once with a `confirmation` promise; the adapter answers the client `awaitingConfirmation` and releases the admission lane, so follow-ups queue and further steers go out while it waits, and the client keeps the steer as an unconfirmed draft. A result other than `cancelled` accepts it, and its row then appears where agy took it in. Sending moves nothing in the stream: the steer takes the next user position only when the prompt before it answers, which is when agy takes it in, so what agy streams from then on is numbered after it as replay numbers it, and a steer refused before that leaves the running reply and later ids untouched (one refused after being taken in, with nothing numbered after it, gives its position back). Until acceptance the provider's answer names a provisional message id; the confirmation names the row's own, and its time, which is when agy took the steer in: no earlier than any row before it, and every row streamed afterwards is stamped later, so a client that orders rows by time puts the steer where history has it. An error answer before agy streamed anything for the steer is a definite refusal (an error after it began answering keeps the steer's row and fails the turn, a -32000 with the login notice), which the adapter publishes as a `steer-refused` notice naming the request so the client returns the draft, and the prompt before it carries the turn again, its end reported as it came; a `cancelled` result or the connection ending leaves the outcome unknown. The end of a prompt a steer superseded publishes nothing, so the turn ends once. Permissions use `PendingInteractions`: the card offers agy's allow-once options as choices plus Reject, names the call when agy gives no file locations, and cancel or exit abandons it with ACP's `cancelled` outcome. Models come from config options (a model family plus `thought_level`), with levels from the legacy ids that extend a family; without config options a choice is applied by selecting the legacy id through agy's `session/set_model`. The chosen model, level and mode are applied again after every load. `usage_update` feeds the context report, which stays after the usage carriers (they sum a turn's prompts, and the context readout takes the newest), live and on reopen, and each prompt's unstable `usage` adds into the turn's carrier (an input agy took, the opening prompt or an accepted steer, whose own prompt reports none takes the transcript's tokens for the same request instead, never both), which `pricing.ts` prices from the generated `prices.ts` (models.dev snapshot, `scripts/update-antigravity-prices.ts`). The coverage report reads ACP's vocabulary from the SDK's `schema/v1/schema.json` and exported method lists (`sdk-coverage.ts` explains the methods it leaves unused).

### OpenCode generations

**V2 native background work.** The provider declares `background-tasks` and
`background-blocking-work`. The manual background API remains, but chat has no
Continue button or disclosure. Only the existing authenticated Hub policy can
automatically follow an accepted steer with backgrounding; standalone gets no
replacement UI. Native `question` awaits `Form.ask`, not `Job.block`, and is not
detachable by `Job.backgroundAll`. Unanswered foreground questions keep their
execution waiting while detached children can continue; child questions retain
their existing parent mirroring. No automatic form cancellation is introduced.
Shell removal and queued batch-wake confirmation use an in-app dialog, with
Cancel focused and layered Escape. Shell targets are revalidated on acceptance.
If settlement removes the invoker while confirmation is open, focus returns to
the surviving inspection action before falling back to the composer. Pointer
invokers are captured explicitly because WebKit need not focus clicked buttons.
Touch preserves composing focus through worker actions. Its disclosure remains
in the bottom in-flow dock across keyboard/viewport changes, never implicitly
promoted to a top overlay. Active rows use two lines for title and reported
agent/model/cumulative usage; Stop stays 44px with 8px separation. Settled rows
remain dense. Desktop and touch share one canonical worker card, not duplicate
tracks. Touch remains deliberately collapsed by default; desktop auto-opens a
new visible working/unknown batch unless the user collapsed its current batch.
Pending follows the same desktop policy for any entries, including paused ones.
Per-conversation choices survive reselection independently for each UI mode;
settlement leaves current expansion alone and permits the next desktop batch
to open. Disclosure policy follows UI mode, not pointer-density media queries.
V2 reserves the parent Stop footprint
before workers appear; worker controls have horizontal and vertical 0.5rem gaps.
`opencode/v2/background.ts` folds successful tool launches and authenticated
synthetic results into independent worker occurrences. Launcher tool rows keep
their costs and success; `toolUseIds` aliases join one worker, and `resultId`
deduplicates pending/delivered/stored reports. Reused children are correlated
only when execution boundaries disambiguate them; otherwise the readable
result stays separate and affected work is uncertain. A settled report renders
after its correlated launcher even if its retained start timestamp predates it.
V2 prepares canonical envelope, launcher and notification facts once, before
ownership-verification awaits. Normalization, child-reference discovery,
background folding and Stop consume that same preparation. Native launcher
clocks, worker kind and owning-message identity remain separate from display
fallbacks; progress or lagging history cannot erase a known supersession.
Consumed replay requires retained identity, stamp, semantic fingerprint and an
occurrence link, not merely an old-looking timestamp.

Complete history reconstructs verified child execution intervals before applying
later idle boundaries to unresolved work. Launcher timing bounds an admission
window, not an exact job start: `time.ran` precedes permission approval, while
accepted-running tool success (`time.completed`, or its native success-event
clock) bounds admission from above. Input-content order can differ from call
order. Aliases require complete child history placing both windows wholly within
one interval, with distinct native start coordinates. A boundary strictly after
one complete window and before another invocation's native start preserves their
separate occurrences, rather than superseding by content position. Excluding the
later invocation does not require its acceptance clock and does not prove aliasing.
Missing, tied, reversed or boundary-straddling windows cannot supply this proof.
This history-only exception preserves parent transcript order; live supersession
and retained control revocations are unchanged.

Activity recovery is independent of Stop authorization. A fresh, complete,
workspace-owned agent transcript plus active-session inventory can verify the
single unambiguous running occurrence after any stream reconnect. Finished
occurrences do not compete with that current run; ambiguous running occurrences
still do. Missing child history, foreign ownership, a later idle boundary,
or retained live contradictions still withhold Working. Shells retain their
cold-start generation fence because their history cannot reconstruct equivalent
execution intervals. None of these activity reads restores revoked Stop proof.
Before granting history-only Working, recovery also consults the existing scoped
execution ledger, even when no launcher was retained. An observed end at or after
the admission window's lower bound, or a later distinct execution starting beyond
its upper bound, vetoes attribution of active-session membership to that launch.
Scoped native boundaries observed before the first child ownership read are kept
in the bounded pre-ownership store described below, outside the shared budget
until the child becomes a worker, without admitting a parent/child association.
A committed child revert cannot erase this already processed counterproof.
An ordinary reconnect keeps it; only replacing a saturated ledger discards it.
The old row becomes activity-unavailable with no invented outcome/end clock or
new Stop authority; its execution clock does not restart. Boundaries before a
new admission, unrelated/foreign events, a first execution starting after
background admission, and exact start replays do not create that veto. This is a
read of the existing bounded ledger and its pre-ownership store, not another
observation cache or buffer.
Distinct-start counterproof keeps the greatest observed native start clock (or
an unknown-clock veto) in one scalar inside the existing ledger record. An older
start replay may not erase that negative evidence or revive the old execution;
the scalar never supplies a positive start, end, outcome or Stop timestamp.
Outcome/activity attribution retains up to 128 distinct native start-proof
digests with their clocks per child in that same byte-budgeted record. Full
proof identity includes native ID, clock, durable coordinates and semantic
fingerprint: equal clocks alone do not make two proofs a replay. Replays coalesce;
exceeding the cap
leaves a sticky attribution-only unknown rather than discarding an intervening
start. A later start beyond an outcome cannot erase an earlier start inside
its interval. Start comparisons use the candidate admission's preceding scoped
observed/transcript end, not the globally earliest start. The first start in
that interval remains compatible with admission, including a delayed first
start; multiple distinct starts in the candidate interval veto uniqueness even
inside the admission window, before launcher acceptance returns. Without an
enclosing boundary, starts before this admission alone do not compete with it;
the existing scalar remains conservative. Unknown clocks and caps fail closed.
Transcript interval context is veto-only: it never enters live execution,
ownership or Stop ledgers. Cold read leases retain only one interval lower-bound
scalar per scoped child. Admission clocks are required to compare scoped observed
start/end counterproof, not as an additional positive activity prerequisite when
no such counterproof exists. Fresh owned history plus active inventory can still
establish cold activity in that case; it does not establish Stop readiness.
Unknown observed starts and retention gaps remain conservative.
A captured activity source that merely read a prior typed idle does not gain a
blanket execution-event fence for the new admission. Historical outcomes use
the separate session-counter publication rule below. Aggregate ledger saturation
still withholds inferred outcomes, not independently covered control/history recovery.

Exact retained start proofs, including nonconsecutive replays, coalesce without a live
occurrence or pending binding. Changed identity, clock or payload is not replay;
deduplication grants no ownership, new occurrence or Stop authority. Capped
proof digests remain deny-only through ledger retirement; no native proof bodies
or additional event log are retained for multiplicity.

Cold Working also requires absence of competing unclassified same-child agent
invocations in the complete parent history, including hidden calls. Requested
child identity is deny-only and never authorizes child IO, a worker row or Stop;
reported child identity takes precedence. Calls disjoint before the candidate's
preceding child end do not compete. Exact launcher restatement is not another
invocation. An ambiguous active child can remain session-active, not Working.

**Report-free outcome publication.** `opencode/v2/session-changes.ts` maintains
one change counter per observed session. A source captures the parent counter
before its first native request and each child counter before that child's first
ownership/history request. Complete history, session-record, inbox and active
membership facets initialize without a bump; subsequent differing observations
advance the counter. New or changed native stream deltas advance it too.
Identical already-known observations do not. This rule uses observation order:
even a differing older or ownerless response can withhold inference, without
gaining authority to replace a newer cache value.

At final synchronous publication, the optional source-guard operation
`projectInferredOutcome` compares the parent and child counters for each
report-free inferred terminal row. Mismatch projects only that row as Unresolved
(`status: "running"`, `stateUncertain: true`, `outcomeWithheld: true`) and
nondismissible. It does not fail the parent read or trigger an automatic retry.
The adapter repeats this per-item projection at publication. `isCurrent` and
`retain` continue to own the separate ownership, activity and bounded-lifetime
contract; explicit parent reports and independently verified activity/Stop do
not derive authority from the counter.

Parent history can finish while children stream, but historical inference
requires an unchanged observation window. Even ordinary new output can withhold
an otherwise unchanged old idle outcome. This deliberately conservative rule
replaces selective outcome counterproof and transfer/retry machinery. The store
keeps digests only: four complete facets and at most 256 delta facets per
session, with a normal 8192-session capacity plus live read pins. Pins prevent
eviction from resetting a consumer's counter; release ends their lifetime.

Covered same-execution Ended activity without a result also withdraws an older
report-free inferred outcome. It preserves the native end clock and legitimate
dismissibility unless `outcomeWithheld: true` independently forbids dismissal;
it creates no result, running clock or Stop authority. Sparse updates cannot
erase the withheld-outcome barrier. A fresh authoritative terminal result can
replace or clear it, including when the previous activity was Unavailable or Ended.

**Native-history reuse has one qualification owner.** The OpenCode-v2-local
`opencode/v2/native-history.ts` module owns complete native transcript reads and
the inbox/record observations that qualify their pending and installed reuse.
Its interface hides mutable qualification metadata. The unchanged shared
`HistoryReuse` helper supplies bounded storage, coalescing and cancellation;
other providers retain their existing helper contract. Worker attribution,
observation counters, activity, ownership, Stop and dismissal authority remain
outside the module.

Relevant contradictory native observations can deny reuse even when their
requests began earlier. They cannot replace raw history as newer truth, grant
report authority or start IO. An installed parent entry compares inbox reports
against its actual native launcher/report scope: unrelated, prelaunch and
already-covered reports remain quiet. Pending entries lack that scope, so a
positive parent-scoped response or overflow can conservatively retire their
installation slot without creating a worker outcome. Existing healthy waiters
still finish; a later independent reader may load current native history.
Exact terminal replay identities, like starts, remain in the same serialized,
aggregate-budgeted execution ledger across negative-only retirement. Up to 128
distinct terminal identities per session are recognized; overflow makes that
session's own ends unknown, which is sticky and withholds its activity, outcome
inference and Stop basis without touching other sessions. Live retention keeps
one tally of distinct end identities, proof keys plus the clocks of ends without
a proof, so ends with and without proofs share the one 128-end cap. The cap keeps
per-session memory bounded, and reaching it fails closed. A complete-history
fold keeps every transcript end. Both ledgers record execution boundaries only for a
known or possible worker: a verified parent, an observed birth with a parent, a
task, or retained boundary evidence (a start alone never makes one). A
top-level conversation's turns and a read-only session lookup add nothing to
either ledger. Any other session's boundaries go to a pre-ownership store
outside both budgets, kept in the ledger's own per-session form: distinct start
proofs and clocks, end clocks and terminal identities, each up to 128 before
that session's own starts or ends become unknown. A live boundary without a
usable native proof is kept as an unknown start or end count for Stop admission
only, so it still withholds a later Stop basis as main's control turn note did,
without changing activity or outcome inference. Cold-recovery and replay
queries read the store for a session the ledger does not hold, so task 5.30's
vetoes, distinct-start counting and retired-start binding behave as if the
boundaries were in the ledger. When the session becomes a worker, live or by a
history reconciliation's ownership verification, its evidence moves into the
ledger and counts against the shared budget from then on; that move asserts no
ownership. The
control ledger does not note those turns. Stop admission instead applies the
store's counts and latest proofs as main applied its turn notes: a consumed or
historical proof is skipped, any other revokes, and an unknown count leaves
admission unresolved. The store holds at most 4,096 sessions and 1 MiB of
serialized payload. Over the byte cap, the least recently active full session is
compacted to a marker whose ends and start clocks are unknown, a few hundred
bytes that stay exact, fail-closed evidence for that session; a full session
costs about 1.5 KB after one turn and up to about 32 KB at 128 turns. Compaction
also comes first at the session-count limit. Only a marker is ever dropped,
oldest first, and only when compaction cannot bring the store within its caps. A drop sets a sticky loss
flag: any agent worker without a birth observed in the current subscription has
unknown ends and starts, across ordinary reconnects, until the ledger is
replaced after saturation. Workers born live and shells, which have no execution
boundaries, are unaffected. A parentless owned record, from a lookup or a
listing, proves a session top-level and removes it from the store without loss.
The store retires with the ledger, survives an ordinary reconnect, and is
replaced only with the ledger.
Replaying an
earlier observed terminal after a later one cannot revoke a current lease or
bind that proof to a new occurrence.

Qualification belongs to the cache entry before any worker consumer exists.
Record visibility and native transcript contradictions affect pending as well
as installed eligibility; retired native replies are still observations, not
permission to install over a replacement. Entering staging can retain complete
raw history, while changed/cleared staging may represent removed content and
deny reuse. Older contradictory replies remain deny-only and never replace a
newer visibility baseline. Equal and disjoint observations preserve reuse.
Metadata follows entry lifetime rather than a separate session ledger; eviction,
generation invalidation and disposal retain their existing storage behavior.

A reload can itself change an observation counter. For example, an old Succeeded
reply may deny a cached Failed transcript; the independent Failed reload crosses
the captured counter window and therefore withholds. A separately initiated
quiet read can then recover Failed. Cache qualification does not move captures,
invent native payloads or automatically retry to obtain that result. See
`docs/adr/0001-native-history-reuse-qualification.md` for the accepted trade-off.

Stream retirement strips the existing worker ledger down to negative execution
continuity instead of discarding it. Scoped end boundaries, start-clock vetoes,
unknown-clock/retention gaps and exact execution replay tombstones survive across
subscriptions of the same provider. Ownership, births, tasks, invocations,
requests, outcomes and occurrence/pending bindings do not survive. Replay proof
identity is deny-only and cannot supply activity, execution timestamps or Stop
witnesses for a new generation. Current history/inventory can still establish
unrelated or compatible new-admission cold activity without borrowing live proof.
Retained starts are explicitly retired and excluded from positive unbound-start
admission when a launcher is restated on a later subscription. Exact old-start
replay stays negative; a distinct current-subscription start remains eligible for
ordinary activity binding, without restoring Stop across the observation gap.
The same entry/byte accounting includes the retained control ledger; apart from
the bounded pre-ownership store above, no second counterproof cache is created. Aggregate saturation stays fail-closed for the
rest of that subscription and the disconnected gap after it; the next
subscription replaces a saturated ledger with a fresh one, and scoped recovery
reads supply authority from then on. The observation gap also ends the control
ledger's projection-loss latch: a worker born after the gap can gain Stop again,
while a pre-gap worker stays unavailable. This replaces task 5.54's sticky
saturation, as the maintainer's review of PR #625 requested. Disconnected reads
consult the stripped ledger too. Provider disposal releases
it; workspace/provider instances never share it.

Cold activity publication has a separate native active-inventory dependency.
After parent history declares its bounded child scope, recovery starts the
existing active-inventory read and retains only one ordered membership bit per
scoped child on the existing source lease. A newer inactive observation marks
only dependent cold activity unavailable and revokes an already returned cold
activity lease. Request order protects newer evidence from older overlapping
responses; cancellation is checked before observation. Unchanged membership,
other-child changes and independently live controls do not borrow this cold
authority. No global inventory snapshot, extra read, outcome or Stop proof is
retained. Starting inventory after scope declaration trades some read
parallelism for bounded pending-read counterproof without a workspace-wide buffer.

Pending notifications are folded after stored messages, not necessarily in their
native chronological order. During complete-history recovery, a dated report
cannot invalidate an occurrence whose launch begins after that report. It may
settle its eligible earlier occurrence; undated reports remain conservative.
Covered Running/session-active evidence can withdraw a report-free historical
completion under the same row/task/type/child and proven execution-alias checks
as Working evidence. Session-active does not restart an execution clock, grant
Stop, or remain dismissible as a terminal outcome. Explicit reports and changed
executions retain their precedence and identity boundaries.

A bare idle boundary alone never completes a worker.
Exact terminal-event replay is recognized from its retained native proof even
without a retained worker occurrence. ID, clock, durable metadata and semantic
payload must still match. Replay grants no ownership/outcome/Stop authority and
cannot settle a newly admitted occurrence. Missing proof retention after saturation
does not suppress a potentially new boundary; recovery remains conservative.

Native child idle records
with an explicit `succeeded`, `failed` or `interrupted` outcome can recover the
corresponding terminal status when a parent notification is missing. This requires
complete scoped child history and exactly one occurrence whose entire admission
window lies after the previous idle and before this first enclosing idle.
Missing-clock, tied, straddling and already-terminal competing occurrences still
block attribution. Unknown outcomes remain boundaries only. This history-only
fold also uses scoped observed execution ends that survive transcript reverts
as veto-only interval boundaries. Matching observed/transcript clocks are not
counted twice, while duplicate transcript clocks remain ambiguous. An earlier
observed end or a distinct start separating the admission from a later outcome
vetoes that outcome; a matching unique terminal can still settle its admission.
An undated observed end leaves a sticky unknown-clock veto in the existing
budgeted ledger record. These extra boundaries and retention gaps apply inside
outcome inference only, not the shared control/admission or visibility fold.
They cannot suppress compatible ended activity or independently covered Stop
recovery after unrelated projection saturation. None of these retained events supplies a positive
outcome, report timestamp or Stop proof, and explicit parent reports retain
precedence. This history-only attribution counts the complete native parent's
competing occurrences even when
a staged parent revert hides their rows. Prefix visibility cannot turn an
ambiguous child outcome into a terminal result; launches proven to belong to
separate child intervals or other children do not compete for that outcome.
Foreground subagent invocations also supply negative interval evidence for the
same owned child, without becoming worker rows or outcome targets. Pending or
running calls that only request that independently owned child are veto-only
evidence too: they establish no ownership, requested-child reads, rows or
controls, and a reported accepted child takes precedence over requested intent.
The complete parent history supplies these vetoes even for hidden invocations.
Publication then applies the session-counter rule above, rather than selectively
revalidating individual inferred outcomes.
Stored parent report clocks describe delivery, not the child's execution end.
A report delivered after multiple runs cannot be assigned by excluding all but
the latest admission. Otherwise ambiguous reused-child correlation requires a
unique exact match to a terminal child response within an unambiguous owned
execution interval. Missing or duplicate matches remain uncorrelated; matching
descriptions, aggregate child success and delivery order supply no identity.
The adapter also retracts an already cached history-only completion when the
covered complete source returns the same qualified execution as unresolved.
That replacement clears stale terminal fields instead of merging them back.
It also accepts covered Working/Needs-answer evidence after a committed child
revert removes an inferred end, restoring running state, progress and the
execution clock. Missing Stop proof does not negate that activity authority.
Explicit parent reports and terminal updates received during the read retain
their existing precedence; an unguarded provider or ambiguous identity supplies
no such replacement authority.
Automatic scheduler admission uses that same exact-execution, report-free
replacement predicate under its source and row-change fences, rather than
allowing sparse upsert merging to retain a revoked inferred completion.
This fallback invents neither result text nor a parent result ID. A fresh scoped
child record supplies outcome visibility: only typed outcomes in the visible
prefix can settle work. A staged suffix is not positive evidence; clearing it
restores eligibility, while committing removes it. Complete stored boundaries
still supply conservative admission/control vetoes. Unavailable ownership or
visibility withholds inference. The counter projection governs inferred-outcome
publication; native request ordering still protects the separate activity guards,
while relevant contradictory observations can deny raw-history reuse regardless
of request start order. Existing ownership, stream-generation and Stop fences
remain required. See [Worker dismissal reads](docs/worker-dismissal-read-architecture.md)
for the bounded counter contract and Hub/browser persistence boundary.
When a returned result still relies on history-only activity, its source also
retains that publication dependency. A later owned terminal event or ordered
child-history or parent-launch counterproof revokes the returned guard, including while an
automatic recovery awaits interactions. Before return, deny-only activity
withdrawal still permits fresh outcome folding; retained live occurrences keep
their independent current-lifecycle projection and Stop rules.
That activity dependency also covers a distinct execution start with no observed
end. Its existing child slot retains the exact immutable cold occurrence, so
processed starts are checked against the same admission predicate as a fresh
recovery, not every launcher ever seen for that child. Before return, a
contradicting start withdraws Working without blanket control-read invalidation;
after return it revokes the activity lease through scheduler admission. First
late starts, exact replays, text noise and unrelated/foreign events do not create
this veto. The slot keeps its existing read lease/deadline and child scope; no
event log, global cache or new positive/Stop authority is introduced.
When fresh covered evidence withdraws a published report-free outcome, the
adapter matches intersecting proven execution alias sets, not just their sorted
primary IDs. Row/task/type/child checks and explicit-report precedence remain
required. This identity match cannot supply a Stop basis.
If a compatible retained alias cohort grows while an older row is awaiting
publication, the older row stays inspectable with activity unavailable. Neither
activity nor Stop projection borrows the newer cohort's valid basis.
Native-read and SSE parent-launch counterproof protect returned cold activity.
A source with already observed launch
counterproof cannot acquire new history-only activity publication authority.
The parent-launch baseline is registered before the first child ownership await.
Each read owns its baseline from native parent-history consumption through its
visible/full folds and publication; an overlapping older response cannot assign
facts to a newer read, even when transcript transport is shared.
An overlapping response that abstains is not promoted to a new native
counterproof baseline against later reuse of the newer observation. Direct
child-history owners retain their own ordered observations for the same rule.
Launcher events received before that initial response are buffered on the read and compared when
its inventory becomes known. The deny-only buffer coalesces exact replays and is
limited to 256 facts / 64 KiB of serialized UTF-16 evidence; saturation withholds
dependent history authority rather than granting ownership or Stop authority.
Changes observed there remain deny-only until activity authority is used:
unverified launch intent grants neither ownership, child reads nor Stop,
and collecting counterproof alone does not invalidate unrelated control reads.
Activity-only child observation also remains continuous before return, including
the final parent lookup. Ordered idle counterproof is retained during that
window without blanket invalidation of prepublication Stop reads; acquiring
history-only activity authority checks the retained counterproof.
The cold native-read dependency is registered when the fold captures Working,
before that final lookup, but capture is not publication. A newer inactive
inventory downgrade cannot hide ordered child-history counterproof by removing
the row from the later Working scan. A stream boundary received before return
instead withdraws pending Working and retires that pending capture without
blanket-invalidating the control read. The final visibility fold may consume
the actual outcome under its own source. Already-published activity still
revokes on a relevant stream boundary; that publication fence is not relaxed.
After return, the same change revokes the retained publication dependency.
Staged-parent visibility rereads own an additional bounded source lease, since
their visible/full-history folds can first consume an outcome after the inventory
source is captured. That lease is published to source observers and checked
alongside inventory authority before returning the reconciled workers.
Automatic background recovery retains those same sources while its concurrent
permission and question reads finish, and validates them again at projection
admission. One cycle owner uses the covered-history deadline (25 seconds by
default), starting when native source evidence transfers rather than during
queue/ownership IO; completion, error, cancellation, reconnect and retirement
release its leases. Cancelled transports still drain before another read takes
their scheduler slot. Identical pending-notice enqueue replays are checked by
normalized content, not delivery clocks; changed payloads and delivery/removal
still revoke the source. Superseded evidence cannot publish activity or consume
recovery progress. Report-free outcomes also pass the final counter projection;
compatible output can proceed without preserving historical outcome inference.

Explicit reports remain readable when their occurrence is ambiguous; in particular, a report before or tied to a
known accepted-running success cannot settle that launch, and an ambiguous
admission window cannot justify report assignment. A unique explicit report may
still settle a legacy launch without a recorded acceptance clock, but missing
clocks never prove aliasing. An old result cannot settle a newer run, and an
aggregate successor name cannot select an arbitrary worker.
For complete-history subagent reports, `historicalReportSeparated` excludes an
older admission only when two distinct native end boundaries at or before the
report prove its whole window lies before the earlier boundary. One end alone
cannot distinguish a delayed older report. A missing first report therefore
need not make a later uniquely attributable run uncertain; unknown, tied,
straddling or overlapping intervals still abstain.

Live projection correlation and control evidence share a bound of 8,192 entries /
4 MiB of conservative serialized UTF-16 payload, not a heap guarantee.
The provider-lifetime control cohort uses up to 2,048 entries / 1 MiB within that
aggregate, including sixteen-guard / 128 KiB admission headroom.
The byte ledger serializes only inserted or changed entries, subtracts their
cached sizes on replacement/removal, and includes JSON escaping and collection
overhead; unrelated events do not rescan retained history. Projection saturation
discards disposable correlation records and latches read-only recovery until the
next observation gap, without clearing retained control proof or known
revocations. The control cohort's own capacity closure stays sticky. Healthy retained targets
can remain controllable without reconnect. Missing, revoked or overflowed proof
uses the existing uncertain state and withholds Stop consistently in live,
history and reconciliation results. Target-specific unavailable stubs prevent
silent readmission; reconnect does not erase them, and unretained targets may
remain unavailable for the provider lifetime. Disposal ends that in-memory
ownership lifetime. Complete-history folds are transient and precede pagination.

The first live inventory closes only after its relevant worker evidence reads
are complete. A failed active-state, shell-ownership, or child-history lookup may
still publish uncertain rows while admitting healthy siblings. Successful but
inconclusive inventory also stays incomplete in connected and standalone callers:
foreign shell ownership or an active listing that omits a running child cannot
authorize a transcript read already in flight. Unverified background-agent
references preserve this fence even when ownership filtering omits their rows.
Absence alone never settles a worker; explicit terminal results retain their
existing handling. A partial-inventory
marker in the existing bounded scope ledger survives read callers. While it is
pending, transcript-only reads cannot admit unretained targets or close initial
inventory; healthy retained siblings keep their controls. Control reads default
to transcript-only; inventory-capable callers explicitly opt in. Fresh inventory
recovery can positively verify unchanged targets and discharge the marker without
a repeated launcher event. Rejected read guards record this negative coverage
immediately, even without an active-read slot; they never grant positive proof.
Scope markers share the existing byte/entry budget. An overlong scope identity
closes new admission; marker-budget exhaustion falls back to a scope gap or global
admission closure. These fail-closed paths preserve healthy retained proof.
Per-read guards still track failures and concurrency.
Neither mechanism reopens completed inventory or clears observation-gap, capacity,
ownership, or unavailable-target guards.

Observation gaps retire existing authorizations without globally closing future
control admission. New post-gap targets require positive native birth and matching
invocation proof under the live-only, non-replaying subscription contract;
post-reconnect content snapshots alone cannot supply that proof. Existing
revocations and actual capacity closure survive reconnect. Background-shell
birth association also corroborates native command fingerprints, without
requiring equal tool/shell clocks. Command-rewriting native hooks may leave that
association unprovable, so controls remain unavailable rather than guessing.
Typed user-command shell notes remain separate from background control/report retention, and
unpublished prelaunch presentation payload is bounded to 128 entries / 256 KiB.
Disposable user-shell classification is bounded to 128 identities / 64 KiB;
unclassified delayed notes remain conservative. These subordinate stores remain
within the aggregate accounting and do not forget genuine worker contradictions
when presentation payload is evicted.

Native V2 history reads subscribe before recovery and merge projected changes
through a bounded change fence. Their snapshot cursor is taken after that merge
and recovery publication, together with the current configuration and concurrent
conversation renames. Large worker
rows already included in the snapshot therefore need not survive the replay
ring merely to attach its stream. Providers without this fence retain the
pre-read cursor so concurrent events are replayed rather than skipped.

`reconcileBackgroundTasks(parent)` reads complete history, all pending inbox
entries, verified child/active evidence and owned shell records. Unlike
Claude's authoritative live list, absence never means cancellation. The adapter
waits for the connected marker, fences recovery generations and live updates,
coalesces reads per parent and limits concurrent parents to four. Failed reads
retain backoff; unchanged successful-inconclusive recovery allows three reads
per external cycle, then parks bounded scheduling metadata outside the runnable
drain. Unrelated source activity can restart an exhausted cycle no sooner than
30 seconds after exhaustion, without polling in quiet sessions. Genuine new
worker evidence, explicit refresh or reconnect can restart it immediately.
The scheduling cohort has at most 2,048 active/queued/parked records. Eviction
carries exhausted deadlines into a scalar fallback instead of granting a fresh
budget. Retained native high-water fingerprints supplement projected-row progress
across removals and alias changes; source and read results use the same continuity.
Their separate per-record limit is 64 entries / 16 KiB serialized-entry payload,
at most 131,072 entries / 32 MiB across the cohort, not a JavaScript heap bound.
Overflow keeps a conservative knowledge-gap marker. These recovery-scheduling
records are separate from native worker-control authorization evidence.
Verified discovery progress may extend recovery, but omission/alias flapping
does not. Dirty updates use a 100 ms throttle and safe per-item fences instead
of discarding every in-flight result. Recovery updates workspace activity even for unselected
parents without making `ChatService.activity()` start a runtime. Recovery is
read-only; child results/hydration do not emit top-level success notifications.
Complete history uses the bounded provider cache only within a connected stream
generation; session events invalidate it and disconnected reads remain fresh.
Verified child parentage is reused in a connected-generation cache bounded to
8,192 entries / 4 MiB; dynamic execution, accounting and revert evidence remains
fresh. At most four underlying child-ownership SDK requests remain outstanding
per provider across stream, history and Stop validation. Capacity releases only
when the SDK promise settles, not when a deadline wrapper returns. Event child
verification shares a one-second deadline and stream cancellation; a failed
child check does not discard unrelated event content.
Concurrent ownership readers share the lookup, not its initiating caller's
deadline or expected parent. Each reader checks parentage independently; the
underlying lookup is cancelled only after its last reader leaves (or its
provider/stream lifetime ends).
Child execution boundaries also constrain unresolved worker occurrences: an
active child may belong to a newer foreground run, so it does not reauthorize
an old task. Stop revalidates fresh parent and child histories. Inventory
recovery reconciles pending child permissions/questions through the same
generation/dirty fences, preserving needs-answer without selecting the parent.

The explicit receipt-keyed `background` route calls `session.background` for
all eligible parent blockers, including shells, through the parent admission
lane. Worker Stop resolves a verified occurrence to child `session.interrupt`
with `resume:false`; shell Stop uses owned `shell.remove`. Shell exit/removal
is not terminal capture evidence: missing capture can produce error, while
confirmed completion and locally retained output are not rewritten as stopped.
Unknown dispatched outcomes resolve inside the receipt store and become
`operation_outcome_unknown`/409 outside it. Accepted/unknown deduplication ends
at settled TTL (default 15 minutes), capacity eviction or adapter destruction;
there is no persistent receipt or automatic replay. Native interrupt has no
atomic generation precondition. Isolated real-provider acceptance passed on
OpenCode 2.0.29/client 2.0.28, including mixed native worker/shell conversion,
stop scopes, notification wakeup and disconnected-result recovery. That prior
acceptance does not validate the new automatic Hub-steer sequence or current
prepared-event/control-cohort implementation against a real model/service.
Their current acceptance uses scripted fixtures and the pinned client 2.1.2
SDK with mock HTTP/SSE; it does not establish current native emission or
cross-session ordering guarantees.
Settled inspection strips show only the outcome and a link to the canonical
parent result, not another copy of its report. Task-list repaint restores the
focused surviving worker/action rather than leaving keyboard focus on the body.
See [Chat's limitations](docs/CHAT.md#background-workers-opencode-v2)
and the pinned source evidence in `opencode-v2-background-work/design.md`.

OpenCode 1.x and 2.x have different server APIs, and a workspace has whichever one its `opencode` on `PATH` is. `src/chat/opencode/opencode-service.ts` spawns `opencode serve` the same way for both (loopback, random port, one password under both `OPENCODE_PASSWORD` and `OPENCODE_SERVER_PASSWORD`) and decides the generation from the readiness answer, never from `--version` text or the binary's path: each probe cycle asks `GET /api/info` (2.x: `{ version, pid, urls }`) and then `GET /global/health` (1.x: `{ healthy, version }`), and the first well-formed body decides. A 2.x server answers every path it does not know — including the 1.x health path — with its web UI's HTML page and a 200, which is why a successful status alone is never readiness. The decision is fixed for that server's lifetime and carried on `OpenCodeConnection.generation`; `openCodeAgentRuntime` in `src/chat/opencode/agent-runtime.ts` picks the provider from it, and a restart decides again, so a replaced binary is served by its own generation without a workspace restart. The reported version is bare semver for both (`1.18.31`, `2.0.13`), so the generation is legible from the status object without a new field.

The two stacks live under `src/chat/opencode/v1/` (`@opencode-ai/sdk`'s `/v2` client — the 1.x SDK's second client, nothing to do with OpenCode 2) and `src/chat/opencode/v2/` (`@opencode/client`, all routes under `/api/…`, events on `/api/event`). They share a normalization core at `src/chat/opencode/normalization.ts`: 2.x's session event vocabulary is 1.18's `session.next.*` generation with the `next.` segment dropped, so the text/reasoning/tool/step/shell/revert/compaction state machines are one implementation keyed by the 2.x names, and each generation contributes a mapper for what it alone has — 1.x its cumulative `message.*` records and `question.*` family, 2.x its `session.execution.*` turn lifecycle, `session.usage.updated`, `form.*` (presented as structured questions, one per field), and `session.message.content.updated` restatements. Every 2.x call is scoped with `location: { directory }`, and events carrying another directory's `location` are dropped before mapping.

**Commands, skills, and reload differ by generation.** 1.x's `command.list` folds skills in (`source: "skill"`) and `session.command` runs either. 2.x's `command.list` holds only config commands; skills are their own catalog (`skill.list`) and run as prompt attachments, the way OpenCode's own 2.x clients send an `@skill` mention. So the v2 provider lists the union (config command, then skill under its id, then built-ins, first name wins) and dispatches each slash name as the entry the adapter matched it to: `parseSlashCommand` returns the entry of the provider's own `listCommands()` answer, and the adapter hands it to `command()` as `listed` (built-ins are recognised by identity). An entry removed or shadowed after classification is still sent as chosen (and refused by OpenCode if gone) rather than falling to a same-named built-in; a caller that passes no entry gets a fresh catalog read. A skill goes out as `session.prompt` with `text: "@<id> <args>"` and `skills: [{ id, mention }]`, everything else as `session.command`. `/reload` is a v2-only provider built-in over `location.reload()`, reported through injected notices. Its success is not the `204`: OpenCode shuts the location down, answers, and rebuilds it after, so the provider waits (bounded, reloads one at a time) for the workspace's `command.updated`, `skill.updated`, `model.updated`, and `agent.updated` following its `location.shutdown`, and reports a reload OpenCode never confirms as unconfirmed rather than successful. A catalog read on the `204` would find even the built-in skills missing. The invoking client re-reads commands, models, and modes when that turn completes; any other open client re-reads them when it next starts a slash query or opens the configuration picker (the idle poll stops once an agent is ready, so it cannot carry this).

**Developing against both generations on one machine.** Homebrew cannot hold both (`anomalyco/tap/opencode-v2` conflicts with `opencode`: both install a binary named `opencode`), but the formula only unpacks a zip, and 2.x honours `XDG_*` for every path it writes. Keep 2.x off `PATH` and give it a private home:

```sh
mkdir -p ~/.local/opt/opencode-v2/bin
curl -fsSL https://opencode.ai/files/bin/2.0.13/opencode-darwin-arm64.zip -o /tmp/oc2.zip   # the URL the tap's opencode-v2.rb points at
unzip -o /tmp/oc2.zip -d ~/.local/opt/opencode-v2/bin/real
cat > ~/.local/opt/opencode-v2/bin/opencode <<'WRAPPER'
#!/bin/sh
V2=$HOME/.local/opt/opencode-v2
export XDG_DATA_HOME=$V2/xdg/data XDG_STATE_HOME=$V2/xdg/state XDG_CACHE_HOME=$V2/xdg/cache
exec "$V2/bin/real/opencode" "$@"
WRAPPER
chmod +x ~/.local/opt/opencode-v2/bin/opencode
```

The isolation is not optional: with default paths 2.x opens `~/.local/share/opencode/opencode.db` — the 1.x database — and applies migrations 1.x does not have. Config (`~/.config/opencode/opencode.json`) is shared by design. Credentials are not: run `opencode auth login` inside the wrapper (2.x keeps them in its own database and imports a `<data>/auth.json` only on its first run); do not copy an OAuth entry that both generations would then refresh. 2.x also ships free public models (`opencode/*-free`) that need no login, which is what the integration test runs on.

Then `PATH=~/.local/opt/opencode-v2/bin:$PATH bun run dev` serves the dev hub with 2.x, and the real-OpenCode integration test takes both binaries at once, each in its own temporary home:

```sh
UATU_REAL_OPENCODE=1 \
UATU_REAL_OPENCODE_V1=$(which opencode) \
UATU_REAL_OPENCODE_V2=~/.local/opt/opencode-v2/bin/real/opencode \
bun test src/chat/opencode/real-opencode.integration.test.ts
```

### Agent accounts

The Hub's Settings page manages the machine's agent logins: OpenCode's providers and Claude Code's account. Those are the agents whose descriptors declare `login.hubManaged: true`; `ACCOUNT_AGENTS` (`agent-account-service.ts`) lists them explicitly and takes each name and login command from the descriptor, so chat and the Hub share one copy of each command. Logins are written where each agent keeps them (OpenCode's store, Claude Code's login), so they apply to every workspace, every Hub user, and the agents' own tools on the machine; the Hub keeps no secret of its own, and no response carries one. The capability is `openspec/specs/agent-accounts/`.

Agent runtimes otherwise exist only inside running workspaces, and a login has to work with none running, so the Hub starts its own (`src/hub/agent-account-runtime.ts`): an `opencode serve` through the same `OpenCodeService` a workspace uses, in a Hub-owned working directory with the workspaces' environment, and Claude Code's executable for short-lived SDK sessions. They start on the first request and stop after five idle minutes, never while a login is pending. One adapter per agent and generation (`agent-account-opencode-v1.ts`, `agent-account-opencode-v2.ts`, `agent-account-claude.ts`, behind `agent-account-adapter.ts`) turns each agent's interface into one model (`agent-account-types.ts`): providers with their login methods and form fields (`agent-account-fields.ts` normalizes 1.x prompts and 2.x forms), saved credentials, and Claude's account.

- **OpenCode 1.x** uses `@opencode-ai/sdk/v2`'s `provider.auth`, `provider.oauth.authorize/callback`, `auth.set` and `auth.remove`. After each change the Hub resets its own server (`instance.dispose`): a 1.x instance that has listed its providers reports a key saved afterwards as `custom`, without a key, until it reloads.
- **OpenCode 2.x** uses `integration.*` and, where the server answers them, `credential.*` (2.0.13 does not: logout and switching are then not offered).
- **Claude Code** reads `accountInfo()` and logs in through the SDK's `claudeAuthenticate`, `claudeOAuthCallback` and `claudeOAuthWaitForCompletion`, which the CLI answers but `sdk.d.ts` does not declare; they are feature-detected, and without them the page names `claude auth login`. Only the `manualUrl` is used, which ends on a page showing a code to paste. Logout runs `claude auth logout`.

`agent-account-service.ts` owns attempts. A started login is finished one of three ways (`agent-account-redirect.ts` classifies it): a device code approved on the provider's site, a code pasted back, or, for a browser login that redirects to a loopback listener on the Hub machine, the address the browser landed on. That address is requested by the Hub only when it is `http:` on a loopback host with the attempt's own callback port and path, once, following no redirect. A secret submitted (key, code, address) is scrubbed from any agent message that echoes it.

A change reaches running workspaces through the internal child route `POST /api/chat/accounts-changed` (`agent-account-propagation.ts`), sent to every running session over its session link (a browser asking for that route through the Hub gets a 404); the Hub runs one agent's changes one at a time and finishes notifying before the next. The workspace replays a removal or switch on its own agent server (1.x `auth.remove`, 2.x `credential.remove`/`activate`), which changes nothing on disk and updates that server's memory without a restart, re-reads Claude's login, bumps the agent's `accountsRevision`, and ticks the inventory. A page re-reads `/api/chat/status` on every inventory tick and re-reads an agent's catalogs when its revision moved. Ready availability also carries `login` (`ok`, `missing`, `unknown`); a missing one shows a notice above the composer, in the model picker and on a `login-failed` row. `src/chat/login-action.ts` builds it from the agent's declared login: a link to `/settings#agent-accounts/<agent>` only on a Hub-served page (the proxy's `uatu-hub` marker, `isHubPage()`, not the base path's shape) and only for a Hub-managed login, and otherwise the agent's own login command.

The Settings pane is `src/hub/agent-accounts-pane.ts`, inlined into the page the way `dashboard-groups.ts` is. The e2e Hub runs the real service over fake runtimes (`tests/e2e/agent-accounts-fake.ts`, `UATU_E2E_HUB_AGENT_ACCOUNTS`); `src/hub/agent-account-real-opencode.integration.test.ts` (`UATU_REAL_OPENCODE`) and the Agent accounts case in `src/chat/claude/real-claude.integration.test.ts` (`UATU_REAL_CLAUDE`) run against the installed agents in throwaway homes.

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

The panel UI (`src/terminal/panel.ts`) handles dock position, split, fullscreen, focus, page-lifecycle release/resume, and message routing across multiple PTY panes. On Windows, `terminal/backend.ts` reports unavailable and the panel button is hidden — uatu doesn't degrade other features.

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
| Sidebar panes available | Pull request (only where the session serves GitHub data), Change Overview, Search, Files, Git Log, Usage — the rest always available; toggle via the per-pane visibility menu. Fresh clients start with Change Overview and Files visible (Git Log, Search, and Usage hidden); stored arrangements always win. Usage is chat-fed (`src/chat/usage-pane.ts` paints it; the sidebar owns the chrome) |

The `withProgrammaticUpdate(fn)` helper in `src/sidebar/tree-view.ts` is what makes Rule A reliable: it suppresses the `@pierre/trees` library's `onSelectionChange` callback during initial mount and `resetPaths`-driven refreshes so library-fired selections aren't mistaken for user clicks. That single helper is the root fix for the historical flake on `tests/e2e/preview-renderers.e2e.ts` (issue #45) and the `follow-mode auto-switch` test.

## Pull request review

The GitHub pull request surfaces follow `openspec/changes/add-github-pr-review/` (option Q1a: a sidebar pane plus its own preview target). They run against GitHub through the session's own `gh` (`gh api` only), or against an in-memory fake for the demo and tests; both sit behind one seam, `GithubService`.

| Piece | Where |
|---|---|
| Wire types shared by child and browser | `src/shared/github-contract.ts` |
| Service seam, the `UATU_GITHUB` setting and the choice between the real service, the fake and none | `src/github/service.ts` |
| The real service: repository resolution, detection, the refresh policy, detail sections, writes with their re-checks | `src/github/gh-service.ts` |
| The `gh api` transport (argv, `--hostname`, `--include`, stdin bodies, timeouts, output cap, version floor, process cap) and the answer reader (GraphQL partial data, section failures) | `src/github/gh.ts`, `src/github/api.ts` |
| Failure classes from status, headers and GraphQL `errors[].type`, and their statuses and words | `src/github/classify.ts` |
| Remote parsing, base repository choice, branch facts | `src/github/remote.ts` |
| One adapter per call: pinned GraphQL documents (or a REST path) and soft parsers; merge readiness as one pure function | `src/github/ops/` (`summary.ts`, `conversation.ts`, `threads.ts`, `files.ts`, `list.ts`, `mutations.ts`, `readiness.ts`, `parse.ts`) |
| GitHub Markdown bodies, relative URLs resolved against the pull request | `src/github/markdown.ts` (over `renderMarkdownToHtml`'s `baseUrl`) |
| In-memory fake and its fictional seeds (`octo-org/uatu`, PR #642, viewer `octo-reviewer`; `octo-org/atlas` and `octo-org/handbook` for a checkout whose base remote names them; with `largePullRequest`, the e2e reset's `githubLarge`, a generated #650 of 250 files sent as GitHub-style patches) | `src/github/fake.ts`, `src/github/fake-data.ts`, `src/github/fake-repositories.ts`, `src/github/fake-large.ts` |
| HTTP adapter for `/api/github/*` (keys live in `src/server/routes.ts`) | `src/github/http.ts` |
| Browser client and the page's one summary/detail store (event-driven refresh, Retry, pending reviews elsewhere; details and their failures are keyed by number for the active repository, so a read answered after another repository became active is returned to its caller but not kept) | `src/github/client.ts`, `src/github/pull-request-store.ts` |
| Read-only merge readiness: the words for ready / blocked, merge methods, head branch fate, pending comments | `src/github/readiness.ts` |
| Pull request pane (pinned top row: state and review decision; summary: title, one status line of checks and the first blocker, and the actions: the one review button, Review / Finish review (n), which opens the review dialog, and Merge on GitHub ↗ when ready, else View on GitHub ↗; then the full-width Details row (`Details  Blockers, 5 checks, 2 reviewers`, `aria-expanded`; the rest of the actions' line on a short touch screen), which the pane allocator keeps in view via `[data-pane-essential-end]`; details: separate cards for Merge readiness, Checks, Reviewers, and Branch and stats, inline on touch and floating beside the pane on desktop; scenario switch). Its rows are `[data-pane-rows]` children, so the allocator ends the pane on a whole row (`wholeRowTrim` in `src/sidebar/pane-stack.ts`) | `src/sidebar/pull-request-pane.ts` |
| PR preview (`?pr=<n>[&tab=files[&file=<path>|&thread=<id>]]`, with `repository=<id>` only for a repository other than the workspace's first Git one; older URLs that name it keep working): Conversation / Files changed. A `?pr=` arrival before the session has collected Git data waits for the repository instead of falling back to the default document (`awaitPullRequestRepository` / `resolvePendingPullRequestPreview` in `src/shell/url.ts`, called from boot and each repository update). On touch, a fresh load of a link naming a file (`&path=`) brings the Preview tab forward; a reload keeps the stored tab (`src/shell/boot.ts`) | `src/preview/pull-request-view.ts` |
| Files changed with inline review on Pierre line annotations and the gutter `+` (several line drafts may be open at once); files in tree order (`src/shared/tree-order.ts`, as the Files pane's PR scope), each under a one-row header pinned within its own file, with View file (the file view) and Comment on a line buttons; Jump to file is one button in the pinned tabs row (`#pr-view-jump`, its list filtered by path, `filterJumpPaths`); the one Review / Finish review (n) button sits in the preview header's tabs row on touch and desktop alike (`#pr-view-review`, pinned with it, `reviewBarShownOn`; its label is one clipped line whose words wrap out of sight where the row is short of room, the count staying; a drawn pause sign, `pausedMarkHtml`, and the reason as its description while sending is paused, as on the pane's Review; a paused Finish review opens the review dialog read-only, which says until when sending waits and disables every write in it); on desktop the review bar it shares with Conversation holds the pending count and Discard review (one paused-write rule for Discard / Finish), and in the file view's Diff it is one slim row, with Unified / Split moved into the one file's header (`placeLayoutControl`). A pending comment is one compact card: the line, `Pending` (its description says only the viewer sees it) and Edit / Discard on its header row; on touch a thread's footer is one row, `Reply…` beside Resolve, whose words sit over a small `Applies now` (`resolveLabel`). A file header's counts (`+added −removed`, as in the tree) follow its name, its marks follow them; short of room the folder shortens to `…/`, then the facts wrap out whole, then the name shortens, with shrink factors a million apart so no part takes a sliver meant for the one before it, and a narrow one-file Diff leaves out the folder its title names. A thread just resolved offers Undo in its folded footer for a few seconds; on touch the bottom tab bar steps aside while a composer has focus (styles.css); the review dialog's Add line comments opens a composer on the first non-blank changed line; the how-to is a hint in the files toolbar (the keys on a desktop, one line on touch) that folds to an icon for the device (`uatu:pr-review-hint-dismissed`), and in the file view's Diff to nothing; a tap on a line's row opens its composer. Everything pinned over the view is measured into `--pr-pinned`, the page's scroll inset (`pull-request-view.ts`). Every file's header is laid out at once, but a diff renders only as it nears the viewport (an `IntersectionObserver` on the preview's scroller, re-created when the scroller changes, also while the file view had set the list aside: `shown`), when revealed, loaded or commented on, one diff per task, then in the background in list order up to 2,000 rows in all; until then a placeholder sized from the patch's rows holds its place, and `content-visibility: auto` skips off-screen files' style and layout. Diffs over 400 rows render as plain text, over 1,200 rows wait for Load diff (`diff-review-model.ts`); the list is `aria-busy` while diffs render. A file's annotations are rebuilt only when a key of everything its cards show changes, so a re-read re-renders only the files it changed; the patch path passes them to Pierre's first render. `reveal` renders its file first and holds the card (focused once it exists) or the file in place across resizes and scrolls not begun by the reader, until a wheel, touch, pointer or key, the next reveal, or the page settles. ⌘F finds text in every file's diff, rendered or not: a file not rendered yet stands in with its diff's lines (from its patch or both sides, see Find and the active surface), and moving to a match in it renders the file (loading a large one) and holds the match in place the same way, sideways too within its code column when Wrap is off (`revealRangeInColumn`) | `src/preview/diff-review.ts` (pure rules: `diff-review-model.ts`) over `renderReviewDiff` in `src/preview/diff-view.ts` |
| PR file view (`?pr=<n>&path=<path>[&rev=base]`, the third state of the PR preview: the tabs row's file crumb tab, ‹ n of m › through the changed files in tree order (the counter opens Jump to file), the path line's #n as a button to Conversation (touch's tabs row leaves Conversation out), the document view chooser and Wrap moved into its facts line): one file at the PR head in the shared Rendered / Source / Diff preference. Rendered and Source mount the file route's payload into `#preview` through the mount's pull request context (`MountContext`), with the `<base href>` on the commit's blob route so relative images and links resolve at the head (a link under it opens that file's view, `anchors.ts`); Diff is Files changed for that file (`mountFilesChanged(…, { only })`), the only place to comment; Rendered and Source show a threads bar with Show in Diff (folded on touch to the chooser, the threads' count and File details, which unfolds the facts, Head / Base, the threads bar and the layout chooser; folded on the base, a Base badge takes the count's place in the row; a desktop preview under 760px wide folds the same way, `data-pr-narrow` on `.preview-shell` from `pull-request-view.ts`, which also drops the eyebrow and shortens Files changed to Files; a wider desktop shows the bar whole but keeps the layout chooser behind File details, whose place is kept where there is no layout; on desktop the header has one arrangement on every tab and mode, the tabs at the controls row's start and, from its end, ↗, the review button, ‹ n of m › or Jump to file, then Copy and Outline, by `order` in styles.css); Source marks thread lines that open the thread in Diff (each stays text a screen reader reads as code: focusable, with the mark as its description, not a button whose name would replace the line), and Rendered marks the block holding a thread's line with a read-only 💬 marker that opens it in Diff (the file route renders with `sourceLines`, so Markdown's top-level blocks and AsciiDoc's blocks carry `data-source-line`, the start line from micromark's events or Asciidoctor's sourcemap, through the sanitizer as digits only and never from the author; the holder is the last block starting at or before the line, `blockHoldingLine`). The facts line has Head / Base for a modified file and, for the branch's own PR, `Same as your checkout` + Open in workspace (or how the checkout differs), compared through the same source renderer. A head that isn't local shows the consent card (Fetch, Review the diff instead, Open on GitHub ↗); a file read refused for want of a credential shows the PR view's connect card (`connectGithubHtml`) without the view chooser. Conversation and Files changed are set aside, not destroyed, while a file is open. The chooser, layout and Wrap reach it through `view-host.ts` | `src/preview/pull-request-file.ts` (pure rules: `pull-request-file-model.ts`), `src/preview/view-host.ts` |
| The file view's server side: `fetchPullRequestHead`, `pullRequestBlob`, `pullRequestTree` and `pullRequestCommits` on the seam (the real service reads Git, see "Pull request files and bases from Git"; the fake answers changed files' two sides and the seed's `headTree`; `head-not-fetched` keeps other PRs' heads remote until Fetch); `POST /api/github/fetch-refs`, `GET /api/github/pull-request/file` (rendered by `renderDocumentSource`, the document pipeline's pure half, after `classifyBytes`; an LRU by commit, path and view), `GET /api/github/pull-request/tree` and the path-based blob route `GET /api/github/pr-blob/<repoKey>/<n>/<oid>/<path>` (only the PR's head or base commit, never HTML, `nosniff`, a sandbox CSP) | `src/github/http.ts`, `src/server/render-dispatch.ts`, `src/document/classify.ts` |
| Keyboard path into inline review: line numbers as buttons ("Comment on line N"), one Tab stop per file, arrow keys; on touch a tap on a line's code clicks its number (`rowTapNumberCell`) | `src/preview/diff-review-lines.ts` |
| A document Diff of a file the current pull request changes links to it: "Review this file in #n" opens Files changed at that file | `src/preview/pr-file-link.ts` (the rule), `src/preview/diff.ts` (the link) |
| A document Diff that is provably the pull request's diff of the file takes its threads and comments (that file's Files changed, mounted in the Diff); otherwise a note says why and lists the file's threads. The rule is the session's (`review` on `GET /api/document/diff`) | `src/github/anchoring.ts` (rule), `src/preview/diff-pr-review.ts` (plan and note), `src/preview/diff.ts` |
| Pull request files and bases from Git: the object reader, the narrow fetch with its private refs, the pull request base registry | `src/document/git-objects.ts`, `src/document/pull-request-refs.ts`, `src/document/pull-request-base.ts` (see "Pull request files and bases from Git") |
| Composer (Write / Preview, ⌘/Ctrl+Enter, confirm before discarding text) and its page-local drafts | `src/preview/pr-composer.ts`, `src/preview/pr-drafts.ts` |
| Whether GitHub takes writes now, and the stale-data wording every surface shares | `src/github/availability.ts` |
| Submit review and discard dialogs (focus returns to the opener, found again after a re-render; footer pinned, and the review dialog's head too, its verdicts first on a short screen; the summary's required / optional guidance follows `summaryGuidance`, the same rule as `reviewSubmitReason`, and ⌘/Ctrl+Enter in it submits (`submitShortcutLabel` lives here for the composers too), or with no review type chosen moves focus to the choice, described by the footer's reason; Discard review's name starts with its words in the dialog and the review bar alike (`discardReviewLabel`); on a phone the verdicts are radio rows and each pending row's path keeps one line (`filePathHtml` from `diff-review-lines.ts`); while sending is paused it opens read-only, and when sending resumes with it open it reads the pull request again (`readDetail`) and shows that answer; Submit and Discard send the pending review shown (`shownPendingReview`), and a `pending-changed` refusal offers Reload; a discarded review is announced as a submitted one is; a dialog closes when its PR leaves the screen; Finish review asks about line comments typed but not added) | `src/preview/review-dialogs.ts` |
| The workspace switcher's Pull requests (also opened at that section by the pane header's search button and the no-PR state's "Browse pull requests…"): the heading names the repository (`Pull requests · octo-org/uatu`), a compact selector when the workspace has more than one Git repository (`pullRequestStore.chooseRepository`, page-local; a `?repository=` pull request URL chooses it too); the open-PR list with an `Open ▾` filter menu, the first three then "Show all n", two-line rows with Viewing / Checked out marks (line 2 short of room drops Fork or Draft, then the checks, whole, by `pullRequestLine2`'s `drop` order, before the author ends in an ellipsis: `fitPullRequestLines`); a number or URL of this repository makes its row active or looks it up, another repository's URL is refused; without a credential one line of connect guidance. A row asks how to open it: View here, or Check out as a worktree…; Go to its worktree when already checked out. See "The workspace switcher" below | `src/shell/switcher.ts`, `src/shell/switcher-model.ts` |
| The "connect GitHub" guidance the preview, the pane and the switcher share | `src/github/connect.ts` |
| Files pane's PR scope: a viewed PR's changed files as a tree, each opening its diff, under a bar naming it (`PR #n` and the title, no `Mocked` chip: the pane and the preview carry it); on desktop the bar and the Changed / All files switch share one `.pane-toolbar` row, the pane's counted chrome, so a short stack (1280×720 with three panes) still leaves tree rows below it | `src/sidebar/pull-request-scope.ts`, `src/sidebar/pull-request-scope-model.ts` |
| What GitHub's answer left out (`PullRequestDetail.omitted`: timeline entries, more threads or files than read, sections GitHub refused): a note at the end of Conversation and above Files changed with Open on GitHub ↗; the open list's `totalCount` beyond its 100 as `n more on GitHub ↗` in the switcher | `omittedNotes` in `src/github/present.ts`, `morePullRequestsOnGithub` in `src/shell/switcher-model.ts` |
| Touch mode's pane stack as an accordion: one expanded pane (a per-device preference, `uatu:touch-expanded-pane`, kept apart from the desktop stack's collapsed flags and heights) takes the stack (the Pull request pane at most, sized to its content); each title is a toggle button over its header row; `revealPane` expands a pane in either mode; a folded Pull request header shows `#n · review state` | `src/sidebar/panes.ts` |
| Compact diff line numbers in touch mode and at phone widths: custom properties set on `diffs-container` (`src/styles.css`), read inside Pierre's shadow root | `COMPACT_NUMBERS_CSS` in `src/preview/diff-view.ts` |

User-facing documentation (connecting GitHub on github.com and Enterprise, the pending review, attribution, readiness and why merging stays on GitHub): `docs/PULL-REQUESTS.md`.

The summary stays on demand (`GET /api/github/summary`), not on `RepositorySnapshot` (task 2.3, decided against): the browser's triggers already ask for it, nothing else needs it, and carrying it would change the public workspace contract and repository-refresh's publish path for no reader.

With `UATU_GITHUB=off`, `GET /api/github/availability` and `/summary`, which a page asks on its own, answer `{ enabled: false }` (a 404 there would be a console error on every load) and every other `/api/github/*` route answers 404; the pane stays `data-pane-unavailable` (out of the stack and the panels menu), and the switcher has no Pull requests section. The routes fall under the existing internal `workspace-api` / `direct-child-api` exclusions. Three import rules keep the PR modules out of the shell's import cycle (joining the preview's and the shell's cycles stops Bun's dev bundle from booting; `dev-bundle.e2e.ts`): `shell/url.ts` reaches the PR view through `registerPullRequestPreviewRenderer`; `preview/diff.ts` opens a pull request through `onDiffOpenPullRequest` (wired in `app.ts`) and builds its links with the leaf `shell/pull-request-path.ts`; and the switcher (imported early by `hub-nav.ts`) asks for navigation with the `uatu:open-pull-request` (View here) and `uatu:show-branch` (← Back) DOM events that the pane handles. `bun run dev --github-fake` starts the dev hub with the fake; see `dev/README.md`.

The workspace's *current* pull request is the checked-out branch's own unless another is *viewed* (**View here**). Viewing is page-local state in the store (`select`, `scopedNumber`, `currentNumber`; while GitHub can't say which pull request is the branch's own, `scopedNumber` judges against its last answer on this branch, so a credential going away doesn't turn a viewed pull request into a mere preview); opening any `?pr=` preview sets it, so the URL restores it on reload and Back/Forward, and choosing the branch's own PR (or **← Back to `<branch>`**) clears it. While a pull request is viewed, the switcher says so (the touch button's eye pill, the desktop chip's second line, the status card (which also names the repository when the pull request is from another of the workspace's Git repositories), and the one Viewing strip on touch's Files and Preview), the Pull request pane shows that PR with no note of its own, Change Overview's label names the branch, and the Files pane swaps its toolbar and workspace tree for the PR scope: a second `@pierre/trees` instance holding the PR's paths (not workspace documents, so it stays out of `TreeView`'s selection and Follow rules), whose rows open the file view (`?pr=<n>&path=<path>`) in the shared view mode and are named with their marks (`pullRequestFileRowLabel`, re-applied over the library's row names by a MutationObserver), with a `Changed n | All files` switch under the scope bar: All files lists every path at the PR head (the tree route, the exposure deny list only, not `.uatu.json`; a head that isn't local asks for the same explicit Fetch). **← Back** returns to where the reader was when they chose View here, kept in page memory only (owner decision, design D19): `activatePullRequestPreview` (`shell/url.ts`) records it (URL and history state) when a pushed `?pr=` opens a pull request other than the branch's own while none is viewed, keeps it while another is viewed, and clears it when the branch's own pull request opens; `showBranchPullRequest` takes it (`takeViewReturn`, which clears it), pushes it and shows it through `showLocationFromUrl` (`shell/history.ts`, the popstate body). History entries carry no viewing state, so Back/Forward don't carry the location: with none known (a reload, a direct URL, a browser Back to the viewed pull request after ← Back) Back falls back to the branch's PR preview, or to the default document when the branch has none. A `?pr=<n>&path=` arrival brings the touch Preview tab forward (`revealArrivedFile`, except on a reload), whether it opens at boot or waits for Git data (`resolvePendingPullRequestPreview`).

### The switcher's pull requests

The workspace switcher (see "The workspace switcher" under Base paths and the hub) also answers what Files and Preview are *viewing*: a pull request that is not checked out, when there is one. With GitHub data it is offered outside a Hub too, holding only the status card and Pull requests.

In a Hub, pull requests are listed under each repository's Checkouts group instead of a section of their own (design D19): a collapsed `Pull requests` expander per group, a count once known, the list read on first expansion and kept expanded while the dialog stays open. The current repository's list is the in-session store. Another repository's is read through the Hub's proxy from a running checkout of it (`workspacePullRequests` in `src/github/client.ts`, `GET /s/<id>/api/github/pull-requests` via `hubWorkspaceAppUrl`), with that checkout's credential; without a `repository` parameter the session answers for its default repository, waiting at most 10 s for a fresh session's first repository look. With no checkout running, the group offers Start. Another repository's list shows only a fresh answer its current source gave in this opening (owner decision "Fresh answers only"): `openSwitcher` clears `state.otherLists`, `otherListModel` drops an entry read through another source or with none running, and each `loadOtherList` replaces the group's entry, so an answer from an earlier opening, an earlier source or a read Retry replaced finds its entry gone and is dropped. A list the checkout marks `stale` (`PullRequestList.stale`, it couldn't ask GitHub) counts as a failure, as any error does: the group says the reason (`Rate-limited · as of <time>`, GitHub's words, or Connect in Settings for a credential refusal) and lists no rows; checkout rows' pull request names and search read only the same fresh entry (`otherListEntry`). Retry posts that checkout's manual refresh first (`workspaceRefresh`; without a `repository` the session refreshes its default one), then reads, so the read reaches GitHub past the checkout's cache and rate-limit gate. The current repository's own list keeps its last list as stale with Retry through a passing failure (no answer, 429, 5xx: `listReadKeepsList` in `switcher-model.ts`) and drops it on a refusal; the session's list cache (`gh-service.ts`) forgets a list after a refusal, so a later outage refuses rather than answering it as stale. Check out captures the remote the list named with the chosen pull request (`ChosenPullRequest.remote`; a list that names none means `origin`, as the contract defines) and keeps it on the creation for Retry, so a source that stops or changes before Create still fetches from it. Choosing another repository's pull request always opens its choice, a pending review there included (View, the default card, then says how many comments are pending). An open choice for another repository's pull request reads the group's facts from the Hub's latest list (`SwitcherHub.pullRequestRepository`), so View goes to the checkout running now, or back to the lists when none runs. A pasted URL naming a pull request in another repository's list makes that row active. The Hub itself makes no GitHub call. Search filters only lists already read; it never reads one. The filter (`PRs Open ▾`) sits in Checkouts' heading, since it applies to every group. Groups show in every Hub workspace unless its session said GitHub is off (`pullRequestsInGroups`); a session with no Git repository asks no summary, so the store asks `GET /api/github/availability` once (`{ enabled: false }` when off, as the summary answers); a workspace in no repository family keeps its session's own list in the Pull requests section beside them (`ownListInGroup`), and when that list has nothing to filter (no credential, stopped) the groups' shared filter moves to Checkouts' heading (`placePullRequestControls`' `filterInCheckouts`). **View in <repository>** leaves a one-shot record of the URL it opens (`shell/view-intent.ts`, sessionStorage), which that page takes at boot to bring its touch Preview tab forward.

| Piece | Where |
|---|---|
| Viewing on the faces: the touch button's eye pill `#n`, the desktop chip's second line `Viewing #n · ← Back` (`#switcher-chip-viewing`), and the status card's Viewing rows with ← Back | `src/shell/switcher.ts`, `src/index.html` |
| Pull requests in the dialog: the heading names the repository (a selector with more than one Git repository), a filter menu, the first three rows and Show all, a typed number or URL looked up after typing pauses, the view-or-check-out choice step (`#switcher-step`; Escape steps back before it closes), Go to its worktree for one already checked out, and a checkout row whose branch has a pull request named by it (`#n title` on line 1, the branch on line 2) | `src/shell/switcher.ts`, `src/shell/switcher-checkouts.ts` |
| Pure rules: pull request lines and order, the filters, the number/URL parsing and lookup text | `src/shell/switcher-model.ts` |
| The Hub's part for pull requests: `findCheckout`, `goTo`, `repositoryName`, `worktreeSource`, `currentRepositoryKey`, `startForPullRequests` and `openPullRequestIn` (another repository's checkout at `?pr=<n>`) | `src/shell/hub-nav.ts` |
| Which running checkout answers for a repository's pull requests, and which to start when none runs (`repositoryPullRequests`) | `src/shell/checkout-model.ts` |
| The Viewing strips `#viewing-strip-files` / `#viewing-strip-preview` (touch; the preview one also on desktop with the sidebar collapsed; none on a short screen; with the touch split view on, only Preview's; beside a status cluster the preview one keeps `--status-corner-width` free like `.preview-header`, and the Files one stops at the usable edge) | `src/shell/switcher.ts`, `src/styles.css` |

Check out as a worktree… then Create worktree creates the checkout through the Hub's worktree family. The Hub part offers `worktreeSource()`, the published family's path and the main checkout. A fork's pull request is one `pull-request` creation. A same-repository one is `fetch` and then its head branch. The client half is `src/shell/pull-request-checkout.ts`. The remote is the list's `remote` as captured when the pull request was chosen (the real service and the fake name the base repository's remote, D3), or `origin` when the list names none. You stay where you are. The new checkout is listed under Checkouts as `Creating…` in `#switcher-creating`, and the pull request's row reads `Checking out…`, so it cannot start twice. Closing the dialog cancels nothing. On success the Hub list is re-read, and the `#switcher-ready` notice says `<branch> is ready.` and offers Go to. A stopped checkout starts first. A failure stays on its row as `Couldn't create · Retry`. The pull request's step shows the reason and a Retry card; both Retries try the pull request as the failed creation captured it, its remote included. Without the Hub's worktree service (`worktreeApi` absent), mocked GitHub data still ends in the labelled "Simulated" result.

uatu never merges (design D11): the pane and the end of Conversation show GitHub's merge readiness read-only, and "Merge on GitHub ↗" links to the pull request. Refresh is event-driven with no timer (design D6): a branch or HEAD change, a PR view opening, returning to the page (focus or visibility, at most every 15 s), the user's own writes, manual refresh and Retry.

### End-to-end coverage

The pull request and switcher surfaces are verified end to end, with real clicks, keys and taps at 1440×900, 390×844 and 844×390; unit tests keep the pure rules (parsers, classification, anchoring, the Git reader, the contract, `switcher-model.ts`). The e2e files:

| File | Covers |
|---|---|
| `tests/e2e/pull-request-read.e2e.ts` | The pane's summary and Details cards, merge blockers, every non-ready state (no pull request, no credential, rate-limited, unavailable), an unresolvable URL, a hostile comment, a long conversation, direct arrival, Refresh, reload and Back/Forward, two Git repositories, touch and landscape |
| `tests/e2e/pull-request-review.e2e.ts` | Comments on each line kind, a reply, deleting a pending comment, Escape and discard confirmations with focus return, drafts across reload, Ctrl+Enter, unsent drafts in Finish review, the verdicts and summary rules, Resolve with Undo, Jump to file, one pinned file header, the head-moved refusal |
| `tests/e2e/pull-request-review-touch.e2e.ts` | Touch review: a row tap opens the composer, the tabs row's Review / Finish, the tab bar stepping aside while composing, Jump to file, one pinned file header, the review dialog on a short screen, 44px targets by `elementFromPoint` |
| `tests/e2e/pull-request-file.e2e.ts` | The file view: modes kept across ‹ ›, thread marks, Show in Diff, View file, relative links, All files, Base, the consent card, the branch's own pull request, touch targets |
| `tests/e2e/pull-request-base.e2e.ts` | The pull request as compare base and the document Diff's notes |
| `tests/e2e/switcher-pull-requests.e2e.ts`, `switcher-pull-requests-folders.e2e.ts`, `switcher-pull-requests-off.e2e.ts`, `pull-request-worktree.e2e.ts` | The switcher's pull request parts through a real Hub: the Viewing faces and Back, one search over both lists, Pull requests under each repository group (collapsed, another repository's list through its running checkout, read again in each opening and when that checkout changes, a failure or stale answer said with Retry and no rows, an earlier opening's answer dropped, Start when none runs, View in that repository) and the filter, a workspace in no repository family (a folder inside a repository, a plain folder; `switcher-pull-requests-off.e2e.ts`: a plain folder with GitHub off), a checkout row named by its pull request, view or check out, the Hub dashboard's Back naming a pull request view, the keyboard, touch and landscape; creating a pull request's worktree |

They run on the in-memory fake (`/__e2e/reset { github: true | "<scenario>" }`) or the real service over the transport fake (`github: "transport"`, with `/__e2e/github` for #42 and its bare remote); `secondRepository: true` adds a second Git repository (`docs-site`, no remote) as another watched root, and `secondRepository: "github"` gives it `origin` at `acme/docs`, which the transport fake answers too. Shared steps and the layout checks (`centreMiss`, `expectTouchTarget`, `pinnedFileHeadersAt`) are in `tests/e2e/pull-request-helpers.ts`. The three newest files run in CI's e2e leg 1 (`playwright.config.ts`).

### The GitHub backend: `gh api`

**Choice.** One setting, `UATU_GITHUB = off | read | full` (unset means `read` until the manual acceptance passes, so writes are opt-in; an unknown value means `off`), read once when the session starts. It is an environment variable only, with no `.uatu.json` key or Hub Settings control:

- `off`: no service; `availability` and `summary` answer `{ enabled: false }`, every other `/api/github/*` route answers 404, and no surface shows.
- `UATU_GITHUB_FAKE=1` (with any other setting): the in-memory fake, unchanged for the demo (`UATU_GITHUB_FAKE_SCENARIO` picks its scenario). It has no read-only mode, so the demo keeps its writes. It answers for the seeded repository the checkout's base remote names (`octo-org/atlas`, `octo-org/handbook` or `octo-org/uatu`), with the pull request the branch names as detection would, and its list names that remote as the real service does; any other checkout answers as `octo-org/uatu` with #642. The scenario and Reset data cover every repository of the session.
- Otherwise the real service. `read` serves pull requests and refuses every write with 403; its summaries carry `readOnly`, and `sendBlockedReason` says writes are off for the session. That is not a pause: only `rate-limited` and `unavailable` count as one (`githubSendingPaused`), with the pause sign and "Sending is paused". A pull request the repository doesn't have is a 404 with `state: "missing"`; only that one drops Retry. `full` also sends comments and reviews.

The Hub passes its own environment to sessions, so `UATU_GITHUB` set on the Hub applies to every workspace. The e2e server never runs the real `gh` transport: a test's reset may ask for the fake (`github: true`) or for the real service over the transport-level fake (`github: "transport"`, built with `mode: "full"`), a Hub child serves the fake when started with `UATU_GITHUB_FAKE=1` (`hubGithubFake` in `tests/e2e/hub-fixtures.ts`), and `tests/github-guard.test.ts` checks both this and that nothing on the file-observation path imports `src/github/`.

**Transport.** The child runs `gh api` only, with an argv array: GraphQL as `gh api graphql --hostname <host> --method POST --include --input -` with `{ query, variables }` on stdin (write bodies included, so a body that starts with `@` is text, never a file), REST reads as `gh api <path> --hostname <host> --include` with `X-GitHub-Api-Version: 2026-03-10` on github.com and ghe.com (Enterprise Server keeps `gh`'s default, 2022-11-28). `gh api` exits 1 for HTTP ≥ 400 and for any GraphQL error, with the body still on stdout, so stdout is parsed whatever the exit code; an empty stdout is a transport failure, classified from the exit code (4: no login) and stderr, which never leaves the child. Reads time out after 15 s, writes after 30 s; stdout is capped at 8 MB; at most four `gh` processes run at once; `gh --version` is checked once against the Hub's floor (`providerCliVersionSupported`, 2.0); the session's stop kills what still runs.

**Statuses.** `classify.ts` decides from the status line, the headers and GraphQL's `errors[].type`: 401 or no login → `no-credential`; 403/404 and SAML SSO (`x-github-sso`) → `no-access`; 403/429 with `x-ratelimit-remaining: 0`, `retry-after`, a secondary-limit message, or GraphQL's HTTP 200 with `RATE_LIMITED` → `rate-limited` with the reset time; 5xx, timeouts, network, an unknown field (`undefinedField`, an older Enterprise Server) → `unavailable`; `gh` missing or older than the floor → `gh-missing`. A repository whose base remote isn't GitHub is `not-github`, and no `gh` process starts. Failures are scoped: a FORBIDDEN under the checks costs the checks (`omitted.unavailable: ["checks"]`), a failed threads or files read costs that section, and a refused action answers its own HTTP status with GitHub's bounded message.

**Repository and detection.** The base remote is `gh repo set-default`'s, then `upstream`, then `origin`; github.com and `*.ghe.com` count as GitHub, the Hub's `GH_HOST` too, and any other host only when `gh auth status --hostname` succeeds (once per host). The branch's pull request comes from `refs/pull/<n>/head` upstreams directly, or a `headRefName` search keeping the head owner's (the upstream remote's owner, else the base's), open first. Detection reruns only when branch, HEAD, upstream or base change.

**Refresh, server side.** Nothing starts a GitHub request on its own: the browser asks (the triggers above). The service shares one in-flight summary per repository, answers a summary younger than 5 s for the same branch facts from memory, backs off `unavailable` from 15 s doubling to 10 min, and stops every request to a rate-limited host until its reset, except a manual refresh (Retry), after which the view's reads go through for 15 s. The open-PR list is cached 30 s; changed files are cached per head commit. Each write re-reads the pull request's head, state and the viewer's pending review first, runs alone per pull request (409 otherwise), and answers fresh detail. Submit and Discard name the pending review the reviewer was shown (its id and comment ids, or `null`); one that differs from GitHub's is refused as 409 `pending-changed` before any mutation, and one with more comments than GitHub's page of 100 lists (its `totalCount` higher) is refused as unverifiable, to be finished on GitHub (`checkPendingReview` in `src/shared/github-contract.ts`, applied by `assertShownPendingReview` in `src/github/error.ts` for the real service and the fake).

**Data.** Detail is two GraphQL reads (Conversation with merge readiness; threads with the viewer's pending review) and REST `pulls/{n}/files` (patches, at most 3,000 files and 4 MB of patches, `omitted.files` when cut). Files changed renders GitHub's patch when the file's two sides aren't sent. Parsers fail soft: unknown enum values read as "other" (an unknown state as closed, an unknown check result as pending, named), unknown timeline and reviewer kinds are skipped and counted (`omitted.timeline`), a file-level thread is `subjectType: "FILE"`. Bodies render through `renderMarkdownToHtml` with relative URLs resolved against the pull request's URL.

Tests use `tests/fixtures/github-fake.ts`, a transport-level fake over the hand-written `tests/fixtures/github/acme-widgets.json`; recording real fixtures is a manual step (task 8.2).

### Pull request files and bases from Git

The real service reads a pull request's contents from Git, never from GitHub's contents API, and the session child's only Git write is one explicit fetch (design D7, D17).

- **Reading** (`src/document/git-objects.ts`): `cat-file -e <oid>^{commit}` decides whether a head (or base) commit is local; `cat-file --batch-check` then `--batch` read a blob's exact bytes (binary-safe, no checkout, filters or textconv; over 20 MB answers `too-large` unread); `ls-tree -r -z -l --full-tree` lists All files, streamed and stopped at 50,000. A Git LFS pointer is recognized (`parseLfsPointer`) and shown as its text with "Stored in Git LFS"; uatu never runs an LFS fetch, and the blob route refuses one as an image. The commits come from the service's memory of the last summary or detail (`pullRequestCommits`), so the blob route's images don't each ask GitHub.
- **Fetching** (`src/document/pull-request-refs.ts`, `POST /api/github/fetch-refs`): only after the reviewer's Fetch (the file view's consent card, All files, Change Overview, or a document Diff's note), and only what isn't local: `git -c fetch.fsckObjects=true fetch --no-tags --no-write-fetch-head --no-recurse-submodules --refmap= [--depth=1] -- <remote> +refs/pull/<n>/head:refs/uatu/pull/<n>/head [+refs/heads/<base>:refs/remotes/<remote>/<base>]`. It runs with the session's environment (the Hub's projected Git credentials), `GIT_TERMINAL_PROMPT=0` and SSH in batch mode unless the session's SSH command is projected; it writes objects, the private ref and, when GitHub's base commit isn't local, the base's remote-tracking ref, and never the working tree, the index, a branch, another remote-tracking ref or `FETCH_HEAD` (`--refmap=` keeps configured refspecs out). A shallow clone fetches with `--depth=1`. A head that is already local (the branch's own pull request) fetches nothing. Failures are classified (`src/shared/git-fetch-failure.ts`, shared with the Hub's worktree fetches) into a missing ref (404: the remote doesn't publish `refs/pull/<n>/head`), no Git credential (403, the "can't fetch" card with Open on GitHub ↗; no contents-API fallback), unreachable (502) and too slow (504 after 120 s); Git's own text never leaves the child. After a fetch, `refs/uatu/pull/*` is pruned to 20 per repository: first the refs of pull requests the service knows are merged or closed, then the oldest by their head commit's date, never the one just fetched.
- **The pull request base** (`src/document/pull-request-base.ts`): a summary with an open pull request for the checked-out branch records `{ number, remote, baseRefName, baseRefOid, branch }` per repository root; `resolveCompareBase` applies it only while that branch is checked out (`mode: "pull-request"`, `base.pullRequest.state` `exact` / `stale`, or the default with `missing`), and the anchor stays `<remote>/<baseRefName>`. A new association or base, and a fetch, notify the session, which collects Git data again (`requestRepositoryCollection`, no reclassification); `diff.ts`'s base cache keys on the same identity. Change Overview's Base row names `#n's base`, and its note offers Fetch for `stale` and `missing`.
- **Anchoring** (`src/github/anchoring.ts`, design D8): `GET /api/document/diff` carries `review` when the repository's pull request is known: exact only when the file is in the pull request, the target is `base`, the base is the pull request's exact one, HEAD is its head and the file is clean; otherwise the first failing reason (`not-in-pr`, `last-commit`, `base-inexact`, `head-mismatch`, `local-changes`, `files-unknown` until the changed files are read). It reads the service's memory (`reviewContext`) and the checkout, never GitHub. The browser (`src/preview/diff-pr-review.ts`) mounts that file's Files changed inside the Diff when exact (`mountFilesChanged(…, { only, fromCheckout })`: one implementation of threads, composers and the pending review), and otherwise keeps the local diff under a note giving the reason, the file's threads (outdated ones marked) each opening in Files changed, and Fetch for `base-inexact` / `head-mismatch`; the lightweight render is `lightweight-render`. A comment sent with `fromCheckout` is re-checked against the checkout and GitHub's head on write (409, draft kept); Files changed's own comments are never checked against the checkout. The fake has no `reviewContext`, so the demo's document Diff is unchanged.

Tests: `src/document/git-objects.test.ts`, `src/document/pull-request-refs.integration.test.ts`, `src/document/pull-request-base.test.ts` and `src/github/pull-request-git.integration.test.ts` run real Git against a local bare remote holding `refs/pull/<n>/head` (`tests/fixtures/pull-request-remote.ts`: `origin` reads as github.com, `url.<bare>.insteadOf` sends fetches to the bare remote). The e2e harness's `POST /__e2e/github { action: "own-pull-request" }` does the same for `github: "transport"` resets, and `{ action: "push-head" }` then gives #42 a commit on the bare remote only (the new-commits notice, `head-mismatch`); `tests/e2e/pull-request-helpers.ts` wraps both.

Unsent text is never lost: every composer saves its text per pull request and location (conversation, inline line, thread reply, a pending comment's edit, Finish review's summary; the verdict is chosen afresh each time) in the page's session storage (`presentationSessionStorage`), restores it after a re-render or reload, and asks before discarding it. The draft is dropped the moment GitHub takes the text (`sendThenClearDraft`). A send first marks the draft with the matching comments already there (`markSending`), so a restored draft is dropped as sent (`draftAlreadySent`) only when a matching comment appeared after its send began; the same words typed again after an earlier comment stay a draft. GitHub's pending review stays the only server-side draft. Whether sending is possible comes from one rule (`sendBlockedReason`): while the summary is `rate-limited`, `unavailable` or `no-credential`, or the PR is merged or closed, composers stay open for drafting and every sending control is disabled with the reason (inline in composers; a pause the preview's banner explains is said once per screen), for the branch's PR and a picked one alike; `no-credential` replaces an open PR preview with the connect card on both tabs. Switching Conversation / Files changed pushes a history entry.

## Find and the active surface

⌘F is owned by the page, not the host. No engine — not Chrome, not
`WKWebView.find` — can scope native find to a subtree, so a browser's ⌘F
matches the tree, the git log, and the terminal scrollback alongside the
document you were reading. Owning find is the only way to scope it, and it
closes the desktop gap for free, since WKWebView ships no find bar at all.

Routing is one line: **⌘F searches the active surface.**

| Active surface | What ⌘F searches | Mechanism |
|---|---|---|
| `preview` | the current view's visible text | `find/` — text-node index + CSS Custom Highlight API |
| `terminal` | the focused pane's scrollback | `@xterm/addon-search` |
| `browser` | the split browser's page | native, in the macOS wrapper |

`appState.activeSurface` is owned by `src/find/active-surface.ts` and is
**deliberately not derived from `document.activeElement`**. Clicking a file in
the tree leaves focus inside `@pierre/trees`' shadow root, so a literal focus
rule would search the sidebar when the user has just declared interest in a
document. Sidebar interaction therefore resolves to `preview` — directing the
sidebar is an act about the document it is directing.

The surface is written only by pointer and focus listeners, which is what makes
follow mode inert: a file event (Rules C/D) changes the selection and the
preview, but cannot move focus or relocate the user's working context. There is
no code path from the watcher to the setter, and
`find/active-surface.test.ts` asserts that structurally.

The flat text the matcher sees keeps inline elements contiguous — that is what
lets a query match across the `<span>`s syntax highlighting inserts — but breaks
at block boundaries: `<p>foo</p><p>bar</p>` indexes as `foo\nbar`, never
`foobar`, so a hit is never reported for text the reader does not see as one
phrase. The separator is backed by no text node, and `locateSpan` refuses spans
that cross the gap, so a regular expression cannot sneak across it either.

One find bar serves both page surfaces via a pluggable engine (`find/engine.ts`);
the xterm search addon happens to take the same three options and report the
same index/total pair the preview matcher does. Highlighting never mutates the
preview — it paints `Range`s through `CSS.highlights`, so rendered output,
mermaid diagrams, anchors, and code-block decorations are untouched by
searching. Because the preview is replaced wholesale on live reload, the
preview engine holds no DOM references across a swap and re-indexes on a scoped
`childList` observer.

Content a surface has not rendered yet can still be found. Files changed draws
a pull request's diffs only as they near the viewport, so it marks each file
not drawn yet with a **stand-in** (`find/stand-in.ts`): the text the diff will
show, from GitHub's patch (`diffFindText` in `preview/diff-review-model.ts`)
or, for a file given as both sides (the fake's), from the rows Pierre will
draw once it has loaded to diff them (`loadSidesFindText` in
`preview/diff-view.ts`), and a way to render it. The text index reads a stand-in's text in place of the
element's children (`buildTextIndex`'s `standIn` hook, recorded as
`standIns` segments), so its matches count in document order with the rendered
ones; they have no range, so they are counted but not painted. Moving to one
asks the surface to render it and hold the match in view once it exists.
Rendered, the surface drops the stand-in, an attribute change the observer
watches, and the re-run finds the same text at the same offsets, so the anchor
keeps the same match current and the count does not change. For that to hold,
a review diff keeps its chrome out of find (`data-find-skip` on Pierre's
gutter, its "N unmodified lines" separators and the no-newline marker, and on
the note or card shown in place of a diff): in Files changed ⌘F reads the
lines' content only, never a line number. A stand-in's lines become separate
rows, so `standInHolding` refuses a match across a stand-in's line break as
`locateSpan` refuses one across blocks. A selected match in a stand-in is kept
across a re-run by its element and its offset there (`buildTextIndex`'s
`anchor`), not by its offset in the page, which moves when text before it
changes (a hint folding). Pierre draws into a shadow root the observer cannot
see, and may draw again later (a diff highlighted once its grammar has
loaded), so each redraw after the first sends an event from its light-DOM host
(`markFindRedrawn`), which the engine listens for while its bar is open, and
the bar re-runs. `find/` imports
nothing from `preview/`; the surface registers its stand-ins on the element.

### Project search (⇧⌘F)

⌘F is scoped to a surface; **⇧⌘F is not**. That asymmetry is deliberate and
matches VS Code: the tree is not a surface you can be "in", so project search
means the same thing pressed from the document, the terminal, or anywhere else.

The corpus costs almost nothing to assemble. `getSession().getRoots()` already
holds every watched document, ignore-filtered (`.gitignore` + `.uatu.json`),
binary-classified, and kept current by the watcher — so `/api/search` reads that
list and matches. There is no index to invalidate and no second walker whose
ignore rules could drift from the tree's. Passing `allRoots=1` swaps in
`getUnscopedRoots()`, which is the escape hatch for a scope narrowed so far that
search would otherwise look broken.

Results stream as NDJSON rather than arriving in one batch: on a docs tree the
difference is invisible, but pointed at a repository it is the difference
between a pane that fills and one that hangs. The sweep is bounded on three
axes — minimum query length, a total match cap, and a per-document time budget
so a slow pattern costs one skipped file instead of the sweep.

Both budgets are checked *between* match attempts, never during one, because a
single `RegExp.exec` is not interruptible from JavaScript. The honest bound is
therefore "deadline plus one attempt". Measured on Bun's JavaScriptCore, runaway
backtracking plateaus around 460 ms per attempt rather than growing without
limit, so that overshoot is bounded in practice — but by the engine, not by us.

Running the sweep in a terminable worker would make the bound ours, and was
built and reverted: `bun build --compile` does not embed the worker module, so
the guarantee held from source and silently fell back in the shipped binary. A
guarantee that only applies in development is worse than a weaker one that
applies everywhere. Every bound that trips is disclosed in the pane; a silently truncated
list would read as "that is everywhere it appears", which is the wrong
conclusion for a reviewer to draw.

Activating a result routes through follow-mode Rule A — it is a user
navigation — then reveals the match with `find/reveal.ts`, which reuses the find
bar's own text index and highlight registry rather than growing a second
painting path. The awkwardness worth knowing about: the corpus is **source**
text while the reading surface is often **rendered**, and matches inside link
syntax, heading markers, or code fences exist in the file but not in the
rendered DOM. So the result lands in whatever view the reader is already using
and falls back to Source only when the match cannot be found there — Source
being where the searched text always exists.

## Media zoom

Images, SVGs, Mermaid diagrams and chat media zoom and pan the same way
everywhere because one folder owns the behaviour and the surfaces only plug
into it. The contract is `openspec/specs/media-zoom/spec.md`.

**Engine and adapter seam.** `src/zoom/` holds the engine — pure transform
math in `transform.ts` (clamp, anchored zoom, fit, the viewer's keep-visible
pan bound and the inline cover bound, actual pixels), the pointer state
machine in `gestures.ts`, fed plain points from Pointer or Touch events, and
`motion.ts`, which both surfaces use to turn pan and pinch intents and arrow
keys into transforms and to commit at rest, keeping their own bounds and taps —
plus the media descriptor (`media.ts`), the polite zoom-level announcements
(`announce.ts`), the inline controller (`inline.ts`) and the one shared
fullscreen viewer (`viewer.ts`). It imports nothing from
`preview/`, `chat/` or `shell/`; `src/zoom/boundary.test.ts` enforces that.
Surfaces pass in what only they know: the real image source (the preview's
`previewImageSource`, never the off-screen SVG placeholder), the link around
the media, where focus returns, and for chat a `blob:`/same-origin source
guard and a caption (the attachment's name). Focus returns from the viewer to
the opener, or for framed media to its activator and on to expand when expand
opened it (`viewerFocusReturn`, `inline.ts`), since a hidden toolbar control
cannot take focus first. The adapters are `src/preview/media-zoom.ts` (document images, the
image file preview, Mermaid as it renders), `src/chat/visual-ui.ts` (inline
zoom on assistant visuals) and `src/chat/media-viewer.ts` (chat's way into the
viewer).

Inline zoom stays inside the media's at-fit box: a frame takes the media's
layout, so nothing around it moves, and is held at that box while zoomed. The
media sits in a clip inside the frame (`display: contents` at fit, the frame's
box once zoomed), and the toolbar beside the clip is never clipped: on media
narrower than 200 CSS px (`COMPACT_MEDIA_PX`) it sits outside the frame
(where exactly, and the scroll watch that keeps it there, is
`zoom/toolbar-placement.ts`; the inline controller says when),
above it or, where that space is out of view (a sticky header, the top of the
scroller), below it, moved left as far as it would otherwise run past the
visible area (a right-aligned image), the visible area being the viewport
cut to every ancestor that clips its overflow (an AsciiDoc admonition), and
placed again on each scroll, page or pinch-zoomed visual viewport, while it shows; media running past both edges of the view gets it beside it at the
top of the part in view, wrapped to that side's room where it needs to be,
or over that top as a last resort; each place is taken only if the
toolbar's whole measured box fits the visible area, in that order, and
where none does the one showing the most visible square pixels of it (the
box within the visible area, less the union of the page chrome boxes over
it), a tie going to the larger share of it, then to the controls less
squeezed (`betterPlacement`, `visiblePixels`). Page chrome is bounded: the
rendered sticky and fixed elements, each covering its border box cut to the
visible area, with the browser's hit test at the sample points as a second
check; no paint beyond the box and no paint order is read (known limits:
shadows, outlines and pseudo-elements beyond the box, restyles with no DOM
change until the next scroll, resize or mutation, and chrome painted beneath
the content counting as covering). The list is read with one pass over the
page when stale (and reused while unchanged, or while a rescan is throttled);
a toolbar is watched exactly while the surface owns the media and the toolbar
shows, and then
scrolls, resizes and any page mutation (other than changes to the frame's own
`class`, `style`, `data-zoom-state`, and `data-zoom-pending` attributes, or
anything inside its toolbar, `ownWrite`) mark the list stale and
re-place it through its one frame queue, and a page that keeps changing (a
streaming chat reply) is read at most every 250 ms; while none shows,
nothing is observed and hidden placements neither scan page chrome nor
hit-test the page (`pageChrome`, `observeChrome`). It
registers no `wheel` listener, so it never holds up a scroll. Touch gets a
pinch through `touch-action: pan-x pan-y` at fit plus a non-passive listener
that claims a second finger, and `touch-action: none` once zoomed; media a
touch zoomed shows fit and expand even where the primary pointer hovers (a
touchscreen laptop, `is-touch-zoomed`, kept through a width change and a
re-render). A
one-finger pan that reaches the media's top or bottom edge scrolls the page
with the rest of its movement, counting only what the page really moved
(`panOverflow`, `motion.ts`); so does a finger left on the media after a
pinch back to fit, which the browser will not take back mid-gesture. Arrow keys pan
focused zoomed media and keep their default at fit; chat's transcript takes
neither a key nor a touch move the media consumed as the reader scrolling,
so following continues (`coordinated-scroll.ts`). The scroll a pan hands on
at the edge goes through the surface's `scrollForReader` where it gives one:
chat's passes it to the transcript's coordinated scroll owner
(`readerScrollBy`), which stays its one position writer, active or not, and
counts it as the reader's movement (upward pauses following, arrival near
the bottom resumes it), never as placement the way `revealBy` does; only a
scroller with no owner scrolls itself. A preview that changes
width (a sidebar drag, a rotation, a window resize) lays zoomed media out at
fit again and keeps its zoom against the new fit box, the same level with
the same media point centred, unless its shape changed (a hidden container,
of zero width, changes nothing, and a zoom carried to a copy not yet laid out
waits for its box); the image file preview, which caps the image at 75vh,
also lays it out again when the window's height changes
(`fitFollowsViewHeight`); the width watched is
the nearest ancestor with a box of its own, since an inline parent (an image
in `*emphasis*`) never reports one. Zoomed, the
media's margins (an image's `hspace`) move from inside the frame onto it, so
the frame clips to the media's own box and its outer box stays put; a fluid
frame (a percentage-width image) holds the image's side margins at fit too,
so its outer box is the bare image's. Media under
96 CSS px on a side (the media's own box, not its frame's margins) gets no
inline controls, only the viewer; a frame counts as small until its
controller has measured it. Chat attachment thumbnails are
viewer-only at any size (they preview a larger image) and get no frame. An image that shares its link
with other content stays a plain link, unframed. `imageKind` (`media.ts`)
decides raster against vector (an image inside a disclosure's
`<summary>`, the one interactive element besides a link that sanitizing
keeps, is left plain like one in a link with other content, and so is a
server-side image map, `ismap` in a link, whose native click carries the
point clicked and which `anchors.ts` leaves to the browser; a Mermaid
syntax-error drawing gets no viewer trigger and no zoom; `src/render/`
only draws and sizes a diagram and reports every outcome to `media-zoom.ts`,
which makes the viewer button with its frame, for a body the preview
presents, and treats an error drawing or no drawing as the diagram gone: its
carried inline zoom is dropped and an open viewer stays on the last valid
drawing, at fit): only an image whose URL names a raster
extension (or a raster `data:` URL) is raster; any other, of whatever origin,
is treated as vector, so it gets no "1:1 actual pixels" or pixelation. Chat
is the documented exception: its URLs (`blob:` previews, extensionless
serving routes) name no format, so it passes the kind from the MIME type it
recorded for the attachment or the captured visual (`chatMediaKind`,
`src/chat/media-viewer.ts`, through `isRasterMimeType` in `media.ts`,
whose one table of raster formats, every JPEG extension, JPEG XL, TIFF,
HEIC/HEIF and the `.cur` icon included, also gives
the raster extensions), unknown being vector. A responsive image's own
bitmap is measured only for raster media zoomed past fit, so zooming never
loads an SVG again. The inline controller has one gate
(`guardCallback`, reading `InlineZoomOptions.active`): every entry point of its own,
each event listener (Enter and Space included), both ResizeObservers, every
deferred frame, the scroll listener's placement, the bitmap probe's load and
the commit timer, runs through it, and while the frame is out of the
document (it is released then) or the surface does not present the media,
writes nothing to the frame and calls nothing on the surface; only
the surface's own commands (`fit`, `restore`, `relayout`, `dispose`) are
not gated, and disposal is terminal (its abort signal removes every element
listener; adopting a kept body makes each retained controller measure again
with `relayout`). A frame taken out of the document releases its observers
and listeners at their next call; chat does not wait for that: it disposes
the zoom of every visual it discards there and then (`releaseChatVisuals`,
for a re-render's unused visual, a removed or rebuilt entry and a reset
timeline), so a conversation switch leaves nothing watching its visuals.

**Zoom session and identity.** Preview zoom lives for one session: the
selected document, view mode and layout. A watched-file edit re-renders the
same session, so `media-zoom.ts` saves each media's zoom before the body is
replaced and restores it once the new copy knows its size (an image's load, a
diagram's render; an image still on its placeholder or loading keeps what
was saved for it). Images match by resolved URL without its `revision`
(removed as text, every other byte kept; the revision refresh sets it as
text too, so the identity sees the query as authored)
parameter and by the link they open, copies of one image by their order
among those copies (`occurrenceIdentities`); a responsive image matches by
every `<source>` before its `<img>`, the ones the browser considers. Diagrams match by position, and a changed diagram
count resets them all. A changed shape (beyond 1%: the aspect ratio of the
media's content box at fit, its border and padding left out, or an image's
intrinsic one, which a fixed `width` and `height` hide from the box)
resets to fit, while the pan carried scales with the border box the media is
laid out at (`InlineZoomState.box`; the shape is `content`), and so does a copy now under the small-media size. An
intrinsic size is known only from a real source (`showsRealSource`: the
preview's off-screen SVG placeholder is none), nor is a box laid out around
a stand-in a shape: the zoom keeps the last real one (`InlineZoomState.realBox`
and `intrinsic`), which a stand-in never overwrites, and none known compares
nothing. What the reader chose on a copy before its first load (a zoom, a
pan, Fit: `readerChoseZoom`, tracked apart from being zoomed) supersedes
the zoom carried to it and is what the next edit carries. A body
about to be replaced has its controllers disposed once their zoom is saved,
or without saving (`releasePreviewZoom`) when a binary notice, commit, diff,
empty state or media player replaces it. A diagram a theme change queued to
render again in place keeps the zoom its last frame had, for an edit that
comes first. An open viewer
follows its media to the new copy even when that copy is off-screen: it loads
an image's real source itself (`syncPreviewViewer`, after a mount or an
in-place revision refresh), and its diagram is queued for rendering without
waiting to come near the viewport, in the same first-in, first-out queue as
the rest (`setMermaidSkipViewportDeferral`). When the media is gone it stays on what it
shows, at fit, without its "Open link". Each viewer load is owned by
what it would show: the latest replacement request wins (one for the source
already shown included), and losing the media abandons only a pending
replacement, never the content the open is still loading. Any other
session closes the viewer and drops all zoom, and so does selecting another
file, at once, before that file has loaded
(`executeLoadDocument`). Such a close is the preview's, not the reader's: no
focus goes back to the media (Follow never moves focus), and the preview is
inert while the dialog closes, so the browser's own focus return cannot land
on its media (`closePreviewViewer`); only the reader's dismissal returns
focus. Preview media state has one owner, the body the last mount attached
while its session is presented (`presents`): zoom markup (a diagram's frame
is added by `media-zoom.ts` when it renders, not by `src/render/`), zoom
input, the carry, the viewer, image loads and diagram renders act only
inside it, so a late load or render of an
earlier revision, or of another file's body while the next one loads, does
nothing, and until the next file mounts the old body's media neither zooms
nor opens the viewer (`InlineZoomOptions.active`). The one thing a load or
an error leaves behind outside the presented body is element-local: the
image observes it (`observePickOutcome`, always, since an error does not
fire again), and it is admitted to that selection's settled pick only while
the body is presented, or on adoption (`admitPickOutcome`, through
`notePickOutcome`); an outcome for a URL the current selection does not
offer is stale and recorded nowhere (an error then fails nothing, a load
changes no zoom state; for an image not in a `<picture>`, any URL but its
current source or the loader's placeholder), and a wait
for a pick ends only on an outcome that settles the current selection. A responsive image is framed as its whole `<picture>`, and the viewer
shows the source the browser picked (`currentSrc`), following a new copy
once its pick is named or settled for its current selection
(`preview/responsive-pick.ts`: `namedPick`, which records each pick it
names with its selection, so one named before it loaded is no pick of the
next selection either; `awaitPick`; never on
`complete` alone) rather than requesting its fallback, and never a
placeholder: a picture showing its SVG fallback's placeholder gets the
fallback's real source (`showsPreviewPlaceholder`, which knows the
placeholder by a marker of its own, never by the shape any SVG `data:` URL
shares); a `<picture>` with no fallback source is media only while a
`<source>` matching its `media` offers a usable candidate, and is framed or
unframed (`releaseInlineFrame`) as resizes change that (`watchPicture`); a new source the
viewer swaps in brings its own format's actions (a picked SVG drops "1:1
actual pixels"). A changed file only a `<source>` names is not refreshed
live (see the `?revision=` paragraph above).
Every fresh mount of zoomable preview content goes through
`mountPreviewMedia` (save, replace, then the visibility loader and inline
zoom, which splits image setup into a style-read pass and a DOM-write pass
and shares one per-document `ResizeObserver` with a read-then-write pass so
large image galleries avoid per-image forced layouts); the other paths are a body replaced by content with nothing to zoom
(`releasePreviewZoom`) and a body kept for a file selected again
(`adoptPreviewMedia`). Chat visuals keep their zoom
across streamed text because the retained visual node keeps its frame: it is
matched by its occurrence in the reply (`data-visual-occurrence`), its captured image kept only while its snapshot (`data-visual-key`), its state, and its mode (`data-visual-plain`: plain in a `<summary>` or framed) are the same (`reconcileChatVisuals`). Zoom is never persisted:
no `appState`, storage or URL.

**Commit at rest.** While input runs, the stage moves only through
`transform`. About 120 ms (`COMMIT_DELAY_MS`) after input stops, the stage is
laid out at its scaled size with only a `translate()` left, so SVG and Mermaid
are redrawn sharp at the displayed scale. The committed state is
`data-zoom-state` (on the viewer's stage, and on the inline frame relative to
fit), with `data-zoom-pending` marking a commit still to come; tests read
those instead of parsing `style.transform`. Raster media renders
`image-rendering: pixelated` only once the reader has zoomed it in past fit
and its pixels are then enlarged past native size on either axis (`rasterEnlarged` in
`media.ts`, for both surfaces); at fit it is smoothed, even when fitting
enlarges it. Inline, a visual-viewport resize (a page pinch) re-decides it
while zoomed, and what counts is the media's content: the scaled box less
its unscaled border and padding (the image file preview's border).

**Viewer details.** Fit keeps the media between the caption and the toolbar
(`fitBandsOf`), unless together they would take more than half its height (a
short landscape phone), where the media is fitted larger beneath them, and panning keeps at least 96 CSS px of it in view on each axis, or all of it or of the stretch where that is less, in the largest stretch of the view's height the caption and the toolbar leave uncovered (`panArea`, also where fit ignores them), never only behind them
(`PAN_KEEP_VISIBLE`, `boundKeepVisible`); in a very short view the toolbar
takes at most three fifths of the height between its and the caption's
margins (never less than a row) and the caption at most a third (never more
than the toolbar leaves, never less than one full line), each scrolling
inside itself past that share; where that minimum does not fit, the
toolbar's bottom margin gives way, down to nothing, and past that the
toolbar stays in view over the caption
(`is-overflowing`, which also lets a plain wheel scroll it); a drag that
starts on the toolbar between its controls pans, like one from the backdrop
(the tracker's `chrome` target, also the caption's; an overflowing caption
is a tab stop whose scroll keys scroll it, and a mouse drag from it pans;
on an overflowing toolbar or caption a touch press that is the only one
down waits 8 px for its direction: mostly vertical, it is that element's
scroll and never reaches the tracker, otherwise it pans from where it began;
a second touch, anywhere, makes every waiting touch part of the gesture, so
two fingers pinch, while one the browser has already taken for the chrome's
scroll stays the chrome's; such a press is part of the gesture state, which
`endGesture` clears);
the area the margin is kept in is the largest stretch of the view's height
the caption and toolbar leave uncovered (`panArea`: between them, or above
the caption or below the toolbar where those are larger), capped to that
stretch, so some media always shows outside the chrome (the whole view only
where the chrome covers all of it); the toolbar's bottom margin gives way in
a very short view, never the safe-area inset below it, and a fit is bounded by the
bands it fitted between, so a short view's centred fit is never pushed; the media has an edge and a shadow so it never melts
into the backdrop. Zoom levels are relative to fit, inline and in the
viewer: the viewer's toolbar shows the level, zoom in and out are
`aria-disabled` (still focusable) at their limits, and a level a control or a
key sets is announced through a polite status region (`announce.ts`; inline
uses one region on `<body>`, outside every Find surface, mounted empty with
the first controller, since some screen readers miss a change to a region
inserted with it), never a gesture. A
backdrop tap closes only once it has settled (no second press within
`DOUBLE_TAP_MAX_GAP_MS`, the window mouse clicks also pair in, rather than
the native `dblclick`, measured from the first release to the second press), so a double-click or double-tap on the media or
the backdrop fits; the toolbar's controls are controls, so pressing one twice
runs it twice. The
viewport cancels every `touchend`, so the click a closing tap would end in
never reaches the page. Closing, Escape included (the dialog's `cancel`,
taken through the close control's path), tears the open down at once rather
than on the dialog's queued `close` event, which would otherwise clear a viewer
opened again in between. While open, the viewer owns the keyboard: a
capture listener on the window, ahead of every page-level shortcut (the
document capture listeners of the terminal and Find included), acts on the
keys it consumes and stops every key there, defaults left to the browser.
Closing to follow Open link returns no focus: the
navigation places it (`afterClose(focusReturned)` tells the surface), and the
element that had focus before `showModal()` is made inert for the close, so
the browser's own dialog focus return passes over it too.
Opened by a click or a tap, the close control the viewer focuses on
opening shows no ring until a key is pressed in the viewer
(`data-pointer-opened`; focus restored on close is the page's own and keeps
its usual ring), judged by the activation
itself (`viaKeyboard`: a key, or a click with no pointer detail), passed by
the surface, and otherwise by the focus the viewer was opened from, read
before `showModal()` moves it. The zoom
level holds its place in the toolbar before the first fit writes it, and
fitted media fits again whenever the toolbar or the caption changes size (a
toolbar wrapping into a second row), so outside that exception the toolbar
never covers it; zoomed media keeps its scale then and shows its level
against the new fit (`fitChanged`). A press on the caption's text is a target of its own in
the gesture tracker (`chrome`, as is the toolbar between its controls): it never dismisses and pairs with no other
tap, so it never fits. Any further press in the viewer, a toolbar control's too,
keeps a backdrop tap from closing it and from pairing with the next one
(`forgetTap` for a press the tracker does not see), and a Safari trackpad pinch (WebKit
`gesture*` events), like the wheel anywhere in the dialog except over a
caption or toolbar scrolling its own overflow (where a plain wheel scrolls
it; Ctrl+wheel still zooms), zooms the media rather than the page. A wheel's
distance is read in pixels whatever unit it scrolls in
(`wheelDeltaToPixels` in `zoom/wheel.ts`, `deltaMode` read before `deltaY`
as Firefox needs: 16px a line, the viewport's height a page; the terminal keeps
its own conversion, unchanged). A `<picture>` activated before the
browser has picked its source opens the viewer once it has, on what it
picked (`openOnceSourcePicked`), as soon as `currentSrc` names it
(`awaitPick`, which also confirms an open viewer's replacement); a pick that
fails opens on the candidate the browser names, failed as it is, and nothing
when it names none (a pick settled for one selection says nothing once the
picture selects again, the viewport's width and height and the device pixel
ratio counting as part of the selection; no density choice is predicted:
where the browser names nothing new and nothing loads within 500 ms, the
image it shows is taken as the pick if the current selection may pick it,
`PICK_SETTLE_MS` in `preview/responsive-pick.ts`); the open is cancelled once the Preview is no longer the surface in front
(`previewIsFrontSurface` in `shell/front-surface.ts`, the shell's one answer
with its change event: another touch tab, the terminal fullscreen or the
notification chat on desktop, another modal open (a modal `<dialog>` or a
rendered `aria-modal` element such as the terminal's confirmation), the Preview inert,
the page hidden; an open modal removed from the page uncovers it, which is
announced too); at most one such open waits, and it acts
only if the viewer has neither opened nor closed since (`viewerLifecycleGeneration`)
and the picture is still in the frame it was activated from (releasing that
frame cancels it). A replacement the viewer keeps across a
`retarget` waits for a copy to confirm its source before it is shown.
Chat lets go of the zoom of every visual it discards (`releaseChatVisuals`:
a re-render's unused visual, a removed or rebuilt entry, a reset timeline),
since a controller otherwise lets go only at its next event. Coarse-pointer controls are never under
44px: one size rule, `clamp(floor, row room, ideal)`, the row room being the
dialog's height less the safe areas and, while a caption shows, the
caption's band (its margin, one line, the gap below), with
the toolbar's padding, gaps and border giving way to what is left, so root
font, insets and view height are one calculation; and media a touch zoomed shows fit and expand,
not the zoom steps, while nothing hovers it and keyboard focus is not inside
it, on any device (the steps stay while either is). A compact
toolbar's place counts as fitting it only with its controls at full size. A step
that cannot change the scale (zoom out at the minimum), from a control, a
key or the wheel, changes nothing (`zoomStepAt`): it does not apply the pan
bound again, so the media does not move, and it leaves fitted media
fitted, and the zoom keys with Ctrl, Cmd or Alt stay the browser's. Both toolbars draw one
CSS icon per action from `data-zoom-action`.
Device pixels are counted as `devicePixelRatio` times the page's pinch zoom
(`devicePixelScale` in `media.ts`), for pixelation and "1:1 actual pixels"
alike; the viewer's zoom range always reaches down to the actual-pixels
scale. When the viewer's viewport changes size (a rotation, a resize), fitted
media fits again and zoomed media keeps its scale within the pan bound; a
relative zoom from a scale the new range no longer holds never moves against
its direction (`zoomAt`, `pinchTransform`). A tap's slop is 12 px for a
finger and 4 px for a mouse (`movedPastSlop`, shared by the tracker and
every toolbar control: each acts on a settled click only, judged by its
own pointer's press, which a drag past the slop or a second pointer
physically down meanwhile (`pointersDown`, not the tracker's baseline; a
finger the browser took for scrolling counts until no touch is left)
unsettles, and a drag that starts on one pans), so a slow, short mouse drag never
dismisses. A release counts as the press's last move (the
tracker's `up`), so a drag ends where it is released and a flick reported
only by its release still pans. Whatever changes the inline controls shown
(a touch zoom marking `is-touch-zoomed`, through `setTouchZoomed`) places a
compact toolbar again for them. In the viewer every command that sets the
transform from outside a gesture owns ending the active gesture, first
thing, before any early return for media with no size: `fitToViewport`,
`zoomByStep`, `showActualPixels`, `swapContent`, a key pan and a viewport
change (`fitChanged`); `apply` itself ends none. The inline controller ends
it in `fit` (the preview's discard), `restore` and its own "now" `apply`.
Content opened, closed or cleared ends it through `endGesture`, so no
caller can leave a gesture measuring from a stale baseline. The caption shows the name the surface gives,
unchanged: spaces kept (`pre-wrap`), a long name wrapped in full.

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

### Add an HTTP route

1. Add the route to `src/server/routes.ts` inside the `buildRoutes(deps)` function. Use `deps` for anything the handler needs (the watch session, the metrics snapshot, e2e helpers, etc.) — do not reach into module-level state from inside the handler.
2. If the route is prod-only or e2e-only, place it inside the appropriate `mode === "prod"` / `mode === "e2e"` branch and add the required dep to the corresponding `ProdRouteDeps` / `E2ERouteDeps` shape.
3. Both `src/cli.ts` and `tests/e2e/server.ts` will pick up the new route automatically — they each `Bun.serve({ routes: buildRoutes(...) })`.
4. If only the Hub calls the route (an internal path), declare its path as a constant in `src/session-contract/paths.ts`, add it to `INTERNAL_SESSION_PATHS`, key the route with `p(THAT_CONSTANT)` instead of a literal, and have the Hub reach it through the session link (`link.url(THAT_CONSTANT)`). If browsers must not reach it through the Hub, give it a refused class in `classifySessionPath`. `api/route-coverage.test.ts` fails a contract-keyed route that the contract's list or `api/exclusions.yaml` does not cover, and `src/session-contract/session.integration.test.ts` requests every listed path from a real workspace session.

### Break the client/server API contract

Two separate revision families live in `src/shared/version.ts`; bump the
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
   bump `HUB_API_REVISION` and/or `WORKSPACE_API_REVISION` for the affected
   domain instead, mirror the pair in `api/contract.json` and the OpenAPI
   `x-uatu-revisions` block, and add a changelog entry to `api/CHANGELOG.md`
   with migration guidance, headed `Unreleased` until the release that ships
   it — CI's compatibility gate (`scripts/api-contract/compatibility.ts`)
   rejects breaking contract diffs that arrive without the bump and the
   guidance.
   A product or bundled-web change alone is NOT a public API break; the
   families move independently.

### Add an e2e test

1. Pick the right feature file under `tests/e2e/` (look at the existing file names — they mirror the `src/` folder taxonomy). If your test doesn't fit any existing file, create a new one named after the feature.
2. Import the shared setup: `import { standardBeforeEach } from "./fixtures";`.
   It boots whichever UI mode the project's device gives (desktop, or touch,
   where it passes through the Files tab and lands on Preview). Two kinds of
   suite are the exception. Chat tests (`chat-*.e2e.ts`):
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
