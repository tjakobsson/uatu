# Web Push delivery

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
unanswered request's conversation id or null (`conversationId`) and every
waiting conversation (`conversationIds`), then continues as for
`?conversation=`, with the URL rewritten to that id. On null it shows the list
with an "already answered" note. The Hub dashboard's Needs your answer
is the same link, and its Working goes to `/s/<ws>/?working=1`, for which Chat
picks the running conversation from its own inventory. The `activity` summary itself stays four
booleans. The same class passes the page's own workspace on to Chat, whose
collapsed strip, sidebar and rail toggles and touch tab say that a conversation
waits or works, or that a reply is new, before Chat has opened
(`renderConversationInventoryAwareness` draws all four from one state). Once it has, `conversationIds` is read with every inventory: a request
raised or answered ticks the inventory stream, and the chooser marks those
conversations. The first opening of Chat goes to a waiting one, except on a
reload; later requests only mark.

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
notice's `awaiting=1`, or the dashboard's `working=1`) through login and document history changes
(`carryNotificationTarget`). Chat opens that exact target or shows its
read error. A matching window is focused without navigating another workspace's
draft. A desktop window too narrow for the split shows Chat over Preview, as the
Chat strip does there (see below); the stored preferences do not change.

## Desktop layout by width

Three modules decide what a desktop window has room for, and none of them
overwrites a stored choice to do it:

- `shell/sidebar-visibility.ts` owns whether the sidebar shows. Above 900 px it
  is a column with a stored collapse choice, and it can *yield* that column to
  Chat. At 900 px and below (`DRAWER_QUERY`, mirrored in `styles.css`) it is the
  rail plus a drawer over the inert work area, closed by its button, Escape, a
  press on the scrim, and `revealPreviewSurface()` when a document is opened.
  `index.html` applies the stored width, collapse and panes before first paint
  (restated, and held to the TypeScript by `shell/boot-stamp.test.ts`) and keeps
  the places of the workspace switcher and the terminal's buttons
  (`data-hub-pending`, `data-terminal-pending`) until the server has answered.
- `chat/surface.ts` owns Chat's side of the work row. `resolveChatLayout` is the
  whole rule: under `CHAT_ROW_COMFORTABLE_WIDTH` the sidebar yields; where the
  two minimum widths fit, Chat is the split; where they do not, a stored open
  panel collapses and one the user just asked for covers Preview
  (`data-chat-overlay`) until something is opened in Preview
  (`uncoverPreview()`).
- `shared/separator.ts` makes the dividers of the sidebar, its panes, Chat, the
  terminal and its panes, and Both's two panes keyboard-operable `separator`s;
  each owner keeps its own drag, limits and storage. The outline's edge is
  resized with a pointer only.

`shell/skip-links.ts` brings each surface on screen the way its own control does
and focuses it. Focus has one ring: the global `:focus-visible` rule in
`styles.css` (`--focus-ring`); a control whose surroundings clip it sets only
`outline-offset: -2px`.
