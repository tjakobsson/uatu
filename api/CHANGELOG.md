# API changelog

Entries are ordered newest first. Every entry has Hub and workspace revisions, a compatibility classification, and migration guidance. Use `None` when no migration is required. An entry is headed `Unreleased` until the release that ships it; the release-prep step replaces that with the version tag (`v0.7.0`), so a consumer can tell which revision pair a given uatu version speaks. An additive change that lands after a pair has shipped gets its own entry under the same pair, stamped with its own release, rather than being appended to the shipped entry.

## Hub 16 / Workspace 40 - Unreleased (render requests)

Compatibility: breaking (Hub and workspace)

### Changes

- The live stream gains the `render` topic (no key, no cursor). Its data is a `RenderRequestNotice`: a render request from one of the workspace's agents for the caller's open pages to carry out. The Hub delivers a request only to streams of the Hub user who sent the conversation its latest message, whichever conversation the page shows. It keeps no cursor: a stream that attaches while the Hub's upstream for that workspace is open also receives that user's requests from the last 15 seconds (the claim timeout), so a client dedupes by `requestId`. Clients that do not subscribe see nothing new. The topic also carries a `RenderPageNotice` (`{type: "render.page", conversationId}`) to the user's attached streams whenever that user's render pages change for a conversation, so a page showing the viewing indicator from `GET /s/{workspaceId}/api/render/pages` reads it again; it is never replayed.
- `ChatEvent` gains `render.page` (`path`: a workspace path, or `null`), published on the conversation topic whenever the page the agent is viewing through the render tools changes. The workspace child's conversation snapshot carries the current page as optional `renderPage`.
- The workspace child serves the internal routes `POST /s/{workspaceId}/api/render/{requestId}/claim` and `/result` (which repeats the claim id in its `claimId` query parameter) and `POST /s/{workspaceId}/api/render/pages/{conversationId}/release` (the holding page ends the render page when it is hidden or left) and `…/moved` (the holding page reports the path its page navigated itself to, or `null` once it left the workspace, with a sequence number per claim so a late report never replaces a newer one, and each result carries the number its page had reached as `seq`, so a result made before a move never puts the older path back; a page that left shows no path again until the next `render_open`) for the web client shipped in the same build, and the internal stream `/api/render/events` the Hub relays (refused through the Hub with 410). The internal read `GET /s/{workspaceId}/api/render/pages` answers `{pages: [{conversationId, path}]}` with the caller's render pages, so a page shows the viewing indicator before it has loaded the chat surface; it never starts the agent runtime. They are recorded in `exclusions.yaml`. The Hub stamps its authenticated user on claims, results, releases and that read; the child refuses another user's with 403.

### Migration

Regenerate strict workspace validators for revision 40: the closed `ChatEvent` union rejects `render.page`. A lenient client may ignore an unknown event type. Regenerate strict Hub live-stream validators for Hub revision 16: the closed `LiveEnvelope.topic` enum and the subscription schemas gain `render`. The topic is opt-in, so a client that never subscribes to it receives no `render` envelope.

## Hub 16 / Workspace 40 - Unreleased (review comments)

Compatibility: additive

### Changes

- `hubGetReviewComments` and `hubReplaceReviewComments` (`/api/hub/review-comments?workspace=<id>&path=<folder>`) keep the authenticated user's pending review comments per workspace on the Hub, so they follow the user across devices and are invisible to other users. The list is revisioned: `PUT` carries `expectedRevision` and replaces the whole list, and a stale write returns 409 with `current`. A comment refers to one quoted place (`lines`, `elementPath`, `quote`) or, when it was pinned to several marked elements, also lists the others in optional `moreAnchors` (one to nine `ReviewAnchor` objects with the same three fields, so at most 10 anchors per comment); a comment without `moreAnchors` reads as before. A comment, all its anchors included, is at most 4096 bytes and a list at most 200 comments; beyond either, 413 with `code` `comment-too-large` or `too-many-comments` and nothing stored. The Hub stamps `updatedAt`; a comment expires 30 days after its last edit and is then no longer listed or stored. A committed write, and an expiry that drops comments, emits the existing `personal` live invalidation, so the user's other pages of that workspace re-read. `path` names the registered folder the calling page was served for: a workspace id can be reused for another folder after the workspace is forgotten, and a page whose folder no longer matches gets 404 with `code` `workspace-replaced` and reads or stores nothing.

### Migration

None.

## Hub 16 / Workspace 40 - Unreleased (HTML document kind)

Compatibility: breaking (Hub and workspace)

### Changes

- `DocumentMeta.kind` gains `html`. Workspace files ending in `.html` or `.htm` are classified as HTML documents instead of `text`; `.svg` stays `binary`. The kind rides every live `document` snapshot and patch.
- The `tool` `ConversationItem` gains optional `images` (one to four `ToolImage` objects: `mimeType` png, jpeg, gif or webp, and base64 `data` of at most 3145728 characters) or `imagesOmitted: true` when a result's image could not be carried. Clients treat the fields as optional. The chat `capabilities` list gains the value `uatu-tools`, declared by Claude Code and OpenCode 2.x when Uatu tool groups are registered.
- The workspace child serves rendered HTML pages through a token-authorized, sandboxed route (`/s/{workspaceId}/html-view/...`) for the web client shipped in the same build. It is internal, recorded in `exclusions.yaml` as `workspace-html-view`; the Hub forwards its `GET` and `HEAD` requests without its login cookie and answers other methods 405. For a stopped or unknown workspace the Hub answers exactly what a running child answers for a token it never minted, so the route does not reveal which workspaces exist or run. The Hub API is otherwise unchanged.

### Migration

Regenerate strict workspace validators for revision 40: the closed tool item rejects `images` and `imagesOmitted`, and revision 39's closed `kind` enum rejects `html`. Treat an unknown kind as text if a validator must be lenient. The Hub's live stream carries these payloads, so strict Hub stream validators need revision 16. Bundled-web revision 7 refreshes cached web clients that do not know the new kind.

## Hub 15 / Workspace 39 - Unreleased (OpenCode context meter)

Compatibility: additive

### Changes

- OpenCode declares `context-total`. Its meter divides the latest call's input, cache reads and writes, output and reasoning by total model capacity. The internal model catalog reports `inputLimit` and `outputLimit` separately from `contextLimit`.
- A `notice` with code `context-compacted` marks a completed compaction. Earlier usage no longer describes the current context.

### Migration

Bundled-web revision 6 refreshes cached clients whose model validators reject the new fields. Clients displaying a total meter should wait for fresh usage after a completed compaction and omit the percentage when capacity is unknown.

## Hub 15 / Workspace 39 - Unreleased (refused immediate steers)

Compatibility: additive

### Changes

- Conversation `notice` items may carry a new `code` value, `steer-refused`. It answers an immediate steer the agent refused after it was sent: `message` is the agent's reason, and the item id is `notice:steer-refused:<requestId>`, naming the refused submission. `code` and `id` were already open strings, so the schema is unchanged.

### Migration

None. A client that sent the named submission can return its text to the composer; any other client keeps showing the notice as a warning.

## Hub 15 / Workspace 39 - Unreleased (agent-declared login)

Compatibility: breaking (workspace)

### Changes

- `ChatAgentDescriptor` gains required `login: { command, hubManaged }`. `command` is the agent's own login command. `hubManaged` says whether the Hub's Agent accounts manage that login. The descriptor rides every conversation summary and every agent's chat status, so the login is known in every availability state.
- OpenCode declares `opencode auth login` and Claude Code declares `claude auth login`; the Hub manages both. Agent accounts still lists exactly these two agents, with unchanged login commands.
- The Hub API and stored data are unchanged.

### Migration

Regenerate strict workspace validators for revision 39: revision 38's closed `ChatAgentDescriptor` rejects `login`. Read `login.hubManaged` before linking to Agent accounts: link to `/settings#agent-accounts/{agentId}` only on a Hub-served page and only when it is true; otherwise show `login.command` to run where UatuCode runs. Do not derive a login command from the agent id. No stored-data migration is required. Hub revision remains 15. Bundled-web revision 5 refreshes cached web assets whose validators would reject the new field.

## Hub 15 / Workspace 38 - Unreleased (withheld worker outcomes)

Compatibility: breaking (workspace)

### Changes

- Closed `background_task` rows gain optional boolean `outcomeWithheld`. True means an inferred outcome was withheld after native observations changed during recovery. The row cannot authorize dismissal, including when its activity is Unavailable or Ended. It grants no result, ownership or Stop authority.
- Parent history does not retry or fail solely because that inferred outcome was withheld. Explicit parent reports and independently verified activity retain their own authority.
- The Hub API and saved-dismissal format are unchanged.

### Migration

Regenerate strict workspace validators for revision 38: revision 37's closed background row rejects `outcomeWithheld`. Preserve this marker on replacement rows and do not allow an Unavailable or Ended fallback to override a true value. Fresh authoritative terminal evidence can clear it; do not clear it merely because a sparse running update omits the field. Clients must continue to use authoritative Hub evidence and conditional revisions for dismissal saves. No stored-data migration is required. Hub revision remains 15 and bundled-web revision remains 4.

## Hub 15 / Workspace 37 - Unreleased (inline assistant visuals and recovery intent)

Compatibility: breaking (Hub and workspace)

### Changes

- `assistant_message` gains optional `visuals`: ordered references to immutable PNG, JPEG, and SVG snapshots captured from explicit Markdown images and fenced SVG. References report pending, ready, or unavailable state; image bytes remain outside the conversation stream.
- Local images retain the first successful capture for each occurrence. Existing workspace file-access policy still applies. External images and SVG resource requests are blocked. Internal authenticated workspace routes serve previews and inert original SVG source.
- Admission is permanent for the first eight observed logical occurrences per native API assistant message, shared across its text parts and including refusals. Each reference's `index` is its current rendered position, not its admission slot; it can exceed seven after reordering. The `visuals` array still contains at most eight entries, and each image is bounded to 10 MiB.
- A streamed assistant text delta may arrive as a full `item.upsert` carrying newly captured visuals. A terminal capture can request the existing conversation resync rather than introducing synthetic sequence identifiers.
- The closed Hub `LiveSubscription` conversation variant now publishes optional boolean `reconnect` for both opening GET `subs` and later `hubUpdateLiveSubscriptions` additions. True requires a nonempty cursor of at most 1024 UTF-8 bytes. Other topics do not accept the field. The GET's `reconnect=1` is a recovery-intent default for opening conversations, not diagnostics alone; a per-conversation boolean overrides it. Later POST additions use only their own flag.
- Recovery repairs possibly missed same-cursor visual metadata only when visual evidence calls for it. A healthy shared conversation already at its head requests resync only when the presented cursor equals its last remembered visual-trailer cursor; otherwise it sends ready without a full snapshot. No new event or cursor fields are introduced.
- Bundled-web revision 4 refreshes older cached web assets before they consume the new assistant payload.

### Migration

Regenerate Hub request types and strict validators for revision 15: revision 14's closed conversation subscription schema rejects the optional `reconnect` property. For a replacement stream, set the GET query `reconnect=1` and present retained cursors in `subs`; an explicit conversation `reconnect: false` overrides that default for a fresh attachment. When URL limits defer a recovering conversation until the POST, send its retained nonempty cursor and `reconnect: true`. Later additions with omitted or false flags remain fresh, independent of the opening GET. Do not expect a snapshot on every reconnect; honor ready, replay and the existing resync signal. Older Hubs may ignore the optional field, so deferred visual repair is not guaranteed with a new client and an old Hub. Existing requests without the field remain valid.

Regenerate strict workspace payload validators for revision 37: `assistant_message` is a closed object, so revision 36 validators reject its new `visuals` field. Apply `item.upsert` as replacement by item id and honor the existing resync protocol. Clients that do not present visuals can continue to show the original Markdown. This Hub correction leaves workspace revision 37 and bundled-web revision 4 unchanged; it does not add a public workspace-child HTTP route.

Match references by their current rendered `index`, accepting nonnegative safe integers rather than assuming indexes zero through seven. Occurrences omitted from an explicit `visuals` array were not admitted; retain their inert fallback instead of fetching their original destinations.

Compatibility with admission choices made by intermediate unreleased test builds is not supported. Existing stored files, IDs, and bytes remain untouched and resolvable. Permanent admission begins on first processing by the new implementation; an old test conversation may therefore display a different set of up to eight previews after upgrading.

## Hub 14 / Workspace 36 - Unreleased (ignored folders listed on demand)

Compatibility: breaking (workspace)

### Changes

- Uatu hides only VS Code's `files.exclude` defaults (`.git`, `.svn`, `.hg`, `.jj`, `.DS_Store`, `Thumbs.db`). Dependency, build, cache and secret-like paths are no longer excluded by name; Git-ignore visibility and explicit `.uatu.json` exclusions govern them.
- A folder Git ignores as a whole is published as a `FolderEntry` instead of being read up front. Snapshot roots carry `folders`, and document patches carry `folderUpserts` and `folderRemovals`. A client lists one level of such a folder on demand; the listing reaches every client as an ordinary patch that upserts the level's documents and subfolder entries and marks the entry `listed`.
- Files written inside unlisted levels during the session are indexed with `gitIgnoreStatus: "ignored"`, at most 2,000 per root, newest first. Files inside ignored folders arrive already classified and are never Follow targets.

### Migration

Workspace revision 36 consumers must regenerate document and live-topic readers for the closed-object `folders` field on snapshot roots and the `folderUpserts` and `folderRemovals` patch fields. Apply folder upserts and removals with the same revision ordering as document upserts and removals. Do not infer that a folder entry is empty: an unlisted entry's contents are unknown until it is listed. Files formerly hidden by name, including secret-like files, now appear unless the project excludes them in `.uatu.json`.

## Hub 14 / Workspace 35 - Unreleased (atomic worker dismissal groups)

Compatibility: breaking (Hub schema); additive (accepted requests)

### Changes

- `POST /s/{workspaceId}/api/personal-worker-dismissals` now publishes a request union of the existing singleton mutation and a version-1 bulk dismissal. This changes the generated request type from an object to a union, so the conservative contract policy requires a Hub revision even though existing singleton requests remain valid.
- Bulk dismissals carry 1–8192 unique execution targets with independent `expectedRevision` values and a 4 MiB body bound. The Hub validates all targets against complete authoritative evidence before applying any selected dismissal and persists successful changes atomically. Account scope, exact execution identity and activity fences remain enforced; bulk requests cannot retire marks or control provider work.

### Migration

Hub clients generating request types from OpenAPI must regenerate against Hub revision 14 to use the request union. Existing singleton callers may keep their version-1 body and 4096-byte bound unchanged. To dismiss a group, send `{version:1, conversationId, operation:"dismiss", targets:[{executionId, expectedRevision}]}` to the same endpoint; do not mix singleton fields with `targets`. On a stale-revision `409`, refetch personal state and current evidence rather than overwriting or assuming any selected dismissal succeeded. Keep retirement as a singleton operation. Stored version-1 records require no migration. Workspace revision remains 35 and bundled-web revision remains 3.

## Hub 13 / Workspace 35 - Unreleased (Recent and ignored Files state)

Compatibility: breaking (Hub and workspace)

### Changes

- Personal workspace state accepts `recent` alongside `all` and `changed` for `filesFilter`. Partial updates retain unrelated preferences; an open client's view remains local.
- Personal state accepts boolean `showIgnored`. Permitted Gitignored files remain in the shared inventory, with independent `gitIgnoreStatus` and optional Uatu visibility exceptions. Snapshots and patches carry the client's ignored-visibility context; snapshots supply the legacy initial default independently of the saved preference.

### Migration

Hub revision 13 consumers must regenerate strict personal-state readers for the `filesFilter` value `recent` and the closed-object `showIgnored` field. Existing All/Changed records retain their meaning and an absent Files view defaults to All. Partial updates retain unrelated preferences.

Workspace revision 35 consumers must regenerate document and live-topic readers for `gitIgnoreStatus`, optional `ignoreVisibilityException`, and the `showIgnored` and `initialShowIgnored` snapshot/patch fields. Preserve these fields through document updates and keep ignored classification separate from exposure policy. Unknown classification stays visible without an ignored/clean assertion.

Files presentation does not override explicit preview URLs. Saved ignored visibility wins; otherwise --no-gitignore shows, otherwise any watched root explicitly requesting respectGitignore=true initially hides, otherwise ignored files show. This aggregation is root-order independent and never rejects conflicting legacy defaults. Git-ignore rules are browsing visibility, not an exposure boundary: use explicit Uatu excludes to prevent delivery.

## Hub 12 / Workspace 34 - Unreleased (permission queue order)

Compatibility: breaking (workspace)

### Changes

- Closed permission items may carry optional `queueOrder`, a nonnegative number ordering pending permissions within the current adapter generation. Smaller positions are answered first per owning conversation, independently of transcript timestamps and lexical request ids. Recovery preserves the provider's pending-list order.
- The renderer, request shortcut, and server approval guard select the same FIFO head. A parent recovery also retires externally answered permissions from a retained owning projection, so a missed reply cannot block the next approval.

### Migration

Strict workspace-payload consumers must regenerate against revision 34 because revision 33's closed permission object rejects the optional field. Preserve `queueOrder` through snapshots and live updates and use it to select the first pending permission per owner. Positions are presentation ordering within one adapter generation, not durable identities or timestamps. Continue addressing replies by the owning conversation and request id. Hub revision remains 12 and bundled-web revision remains 3; workspace revision participates in matching-assets checks.

## Hub 12 / Workspace 33 - Unreleased (partial launch continuity)

Compatibility: breaking (workspace)

### Changes

- Closed `WorkerActivity` payloads may carry optional `launchRef`, an opaque provider-proven reference connecting partial live observations to the same launch's qualified execution identity. It supports automatic private dismissal recovery without matching by row, child session, display clocks or UI folding.
- The reference is presentation-continuity data only. It is not a saved-dismissal identity or alias and grants no Stop permission. Genuine reuse or contradictory native evidence must not inherit it; it may be absent or change when the provider observation lifetime ends.
- Dismissal recovery still requires authoritative retirement confirmation for the qualified execution identities. A reference alone cannot clear unresolved identity, persistence or visibility fences.

### Migration

Strict workspace-payload consumers must regenerate against revision 33 because revision 32's closed activity object rejects the optional field. Preserve it through conversation snapshots and live updates without adding it to dismissal keys or Stop requests. Keep unknown or unmatched occurrences visible and retain failure guidance when retirement is unconfirmed. Hub revision remains 12 and bundled-web revision remains 3; workspace revision participates in matching-assets checks.

## Hub 12 / Workspace 32 - Unreleased (worker activity and private dismissal)

Compatibility: breaking (Hub and workspace)

### Changes

- Closed background-task payloads can carry independent `activity` and `control` observations. Verified task activity, active-session-only evidence and occurrence-specific end without a result are distinct. Working does not authorize Stop; current ownership and retained exact-occurrence proof still govern every native mutation. Unresolved never implies successful completion.
- The existing single live stream accepts an opt-in, no-cursor `personal` topic carrying only `{category:"worker-dismissals"}`. Its account/workspace-scoped invalidations bypass shared child-topic fanout. Fetch personal state on attachment/reconnect and invalidation; never put personal marks in shared activity or conversation events.
- Authenticated workspace-prefixed personal worker-dismissal GET/POST operations persist exact-execution marks privately per account. Conditional per-entry revisions merge concurrent device dismissals without changing provider history, work, terminal outcomes or canonical requests. The API rejects principal selectors, invalid scope, stale evidence and full/unavailable storage.
- Verified activity and pending requests remain visible despite old dismissals. Successful retirement is durable. If retirement persistence fails or is unconfirmed, chat stays available with personal-storage failure guidance; an old mark can reapply to an unavailable row after restart during that failure, never to currently verified activity or pending requests.
- Internal child activity carries a content-free `unresolved` fact alongside `working` and `awaiting`. Unverified background work no longer counts as verified Working; the Hub retains an observed-work epoch through uncertainty instead of manufacturing a Finished badge. Genuine quiet after resolution can finish that epoch without an intervening return to Working. Existing Awaiting behavior remains unchanged: attention cancels prior completion eligibility; clearing a request alone does not create a finish. First-seen unresolved/quiet state does not invent prior work. Public workspace-summary fields and revisions are unchanged; this child route is internal and unversioned.

### Migration

Strict clients must regenerate the expanded Hub live-topic vocabulary and workspace background-task schemas. Interpret activity independently of Stop availability, preserve last-seen/end provenance and treat missing evidence conservatively. Do not create another EventSource, infer task ownership from a reused child session, reply to requests twice or replay native mutations. Personal dismissal revisions are not Stop authorization tokens. Existing device-local dismissal IDs are not migrated into Hub account state. Bundled-web revision remains 3; the workspace API revision participates in asset matching.

For strongly identified OpenCode V2 executions, only provider-proven execution identities and aliases match dismissal marks. Older unqualified call/task marks remain stored unchanged but are not honored for these executions: previously dismissed V2 rows can reappear and may be dismissed again using their current qualified identity. Do not bridge these identities through a shared call, task or child identifier; contradictory native launch facts can denote another execution.

Notification-only V2 rows can carry a separate qualified provisional identity naming the admitted native notification, not a launch execution. It remains stable through replay/restart without clocks, status or display text. It supplies no activity or Stop authority. The consumed native data does not prove exact notification-to-launch association, so a later launch row may reappear instead of inheriting the provisional dismissal through a child/time match or UI fold. Contradictory source/worker evidence does not inherit that mark.

When a V2 activity envelope withholds identity because native evidence is incomplete, keep the row visible with dismissal guidance. Missing qualified identity is not permission to substitute a bare call, task or result key.

## Hub 11 / Workspace 31 - Unreleased (explicit local discard)

Compatibility: breaking (workspace)

### Changes

- Closed `QueuedMessage` payloads may carry `admissionUncertaintyId`, a fresh opaque server token only for classified settled unknown steer admission. In-flight admission, resume and withdrawal uncertainty do not qualify. Generic `unconfirmed` alone does not permit discard; the existing scoped cancellation-only withdrawal retry is unchanged.
- Internal authenticated, origin-checked `POST /api/chat/conversations/:conversationId/queue/:messageId/discard-unconfirmed` accepts only `{requestId, uncertaintyId}` and returns only `{discarded:true, outcomeUnconfirmed:true}`. It refuses stale tokens and confirmed records. The existing `removed` queue change denotes local record removal, not native cancellation or delivery acknowledgement.
- The Hub namespaces discard request IDs by its verified account, running workspace and operation path. The adapter also scopes its receipt to the conversation, message and uncertainty token. Client-supplied privileged headers grant no identity or policy authority; discard does not consult or apply automatic background preferences.
- Discard never sends, cancels, resumes or backgrounds anything. The original may still arrive. Other messages stay queued until explicit Send now or a later normal idle transition; an old pending drain does not authorize delivery. Original unknown receipts remain unknown. Read-side absence never proves non-application.

### Migration

Strict workspace consumers must regenerate against revision 31 because revision 30's closed queue payload rejects the optional token. Confirm the local-only warning before sending the same entry's current token, and require both true acknowledgement fields. Do not fall back to ordinary Remove, restore the discarded copy into the draft, or replay the original operation. Hub revision remains 11 and bundled-web revision remains 3; the workspace revision participates in the matching-assets handshake. The new route remains covered by the existing internal workspace API exclusion rather than becoming a public Hub operation.

## Hub 11 / Workspace 30 - Unreleased (native worker report clocks)

Compatibility: breaking (workspace)

### Changes

- Closed `background_task` items can carry optional `terminalReportedAt` in Unix epoch milliseconds. It preserves a native terminal notification's provider clock for newest-first finished ordering, including notification-first correlation. Zero is valid; missing/invalid clocks remain absent, never local receipt time or a missing-time zero fallback.
- This is **not** execution completion: OpenCode V2 live inbox events time admission, while stored synthetic messages time delivery. Recovery can therefore change the available report clock and order. The clock adds no worker-state, usage, duration or cost authority. Launcher tool completion remains separate from the independent worker's report.

### Migration

Strict workspace consumers must regenerate against revision 30 because revision 29's closed background item rejects the new property. Preserve its optionality and report provenance. Prefer a worker's actual execution completion when available; otherwise use its terminal report, reported execution duration, then launch time for finished ordering. Label report clocks as **Reported**, not an exact finish time. Do not substitute an aliased launcher's end clock for its worker. Hub revision stays 11.

## Hub 11 / Workspace 29 - Unreleased (pending submission identity)

Compatibility: breaking (workspace)

### Changes

- Closed `QueuedMessage` payloads can carry `submissionId`, a server-owned opaque identity scoped to one conversation's pending submission. Its initial held/native ID is preserved through queue/steer switches, uncertain admissions and recovery while known to the adapter. Newly recovered native entries without a known identity start with their native ID. It carries no account metadata and does not replace the original client `requestId` echo.
- Pending action labels keep their number through native handle changes and intermediate empty withdrawal snapshots. The renderer retains live identities plus at most 64 recently absent identities, never absent DOM nodes. Conversation reset clears numbering. This is bounded presentation state, not durable identity or mutation deduplication; adapter recreation can lose a previously converted identity.
- Pause bookkeeping follows observed settlement identity rather than wall time: late wake acknowledgements cannot erase a newer interruption. Confirmed or ambiguous Stop application retains held-queue dormancy; a delivery-only switch to Queue does not authorize restarting execution. This corrects existing behavior without adding payload fields.

### Migration

Strict workspace payload consumers must regenerate against revision 29 because revision 28's closed `QueuedMessage` rejects the new property. Use `submissionId` only to correlate pending presentation within a conversation; fall back to `id` for older payloads or unexpected duplicate logical IDs. Continue targeting every mutation by the current `id`. Do not infer identity from client request IDs, timestamps, content, accounts or generations, and do not replay mutations. Retain live numbering and only a bounded recent-transition window, clearing it when switching conversations. Hub revision remains 11.

## Hub 11 / Workspace 28 - Unreleased (native side answers)

Compatibility: additive from workspace revision 27; breaking (workspace) from revision 24

### Changes

- OpenCode V2 declares `side-generation`. Internal authenticated, origin-checked `POST /api/chat/conversations/:conversationId/aside` accepts only `{requestId, question}` (nonempty, at most 16,384 UTF-8 bytes) and returns only `{text}` with no-store. It uses native `session.generate`, not prompt/interrupt/background, and does not admit conversation history or run an agent tool loop. Missing capability returns 409; foreign conversations return 404. V1/Claude do not offer the command.
- `/btw` uses the isolated action and page-local answer presentation. A tool-call-only native result can be empty; no Uatu tool executor or automatic retry is introduced. Personal side answers are not cached in shared workspace receipts. The initiating page prevents concurrent duplicate clicks; a fresh explicit request performs fresh inference, without a durable exactly-once claim.
- An unconfirmed steer withdrawal returns 409 with the additive code `steer-withdrawal-unconfirmed`, not a missing-entry conflict. The existing `unconfirmed:true` pending marker also covers withdrawal: retain input and attachments and reconcile read-only; passive absence, including filtered/reverted history, does not confirm cancellation. A client with withdrawal-specific uncertainty may offer an explicit **Retry withdrawal**, cancelling only the original inbox ID without editing, conversion or resubmission. Admission/resume uncertainty remains read-only. No mutation is retried automatically, and per-entry in-flight locks prevent duplicate/conflicting clicks. Retry classification is page-local; the generic marker alone does not grant the exception after reload. No new payload fields or closed-enum values are introduced.

### Migration

Strict workspace payload consumers upgrading from revision 24 must regenerate against revision 28, including the revision 25–27 pending-input and worker changes below. Preserve `delivery`, `paused`, `unconfirmed`, worker-session identity, and worker uncertainty; accept the new queue change kinds and recover unknown mutations read-only rather than resubmitting them. The Hub revision remains 11. Same-build web clients use the new side-answer endpoint; it remains an excluded internal child route, not a public Hub operation. Existing personal background policy and strict pending-input contracts remain unchanged.

## Hub 11 / Workspace 27 - Unreleased

Compatibility: breaking (workspace)

### Changes

- Closed `QueuedMessage` payloads can carry `unconfirmed:true` when steer admission or paused-batch resume may have applied. Retain the input and attachments, suppress repeat/edit/remove/batch mutations, and recover state read-only. Inbox presence confirms admission, not a batch resume. Late acknowledgements may update visible state but never initiate a delayed background follow-up.
- Internal same-build steer action responses can carry `automaticBackground`: `not-needed`, `accepted`, `unavailable`, `failed` or `unknown`. Primary acceptance survives partial/unknown background outcomes; accepted means only native request acknowledgement, not delivery, affected counts or worker completion.
- Retained composite receipts are initiating-account scoped and snapshot the first policy. Accepted and primary/follow-up unknown results remain bounded by the existing 1,000-entry, 512 KiB, 15-minute in-memory receipt limits. Expiry, eviction, adapter recreation or process restart end receipt protection. Unknown handles are bounded by the existing pending dock; no durable journal or reconnect/reload mutation replay is introduced.
- Native steer/resume unknown receipts remain retained even without automatic-policy context. Missing private child trust does not merge authenticated accounts: a separate opaque internal operation key preserves deduplication without asserting a principal or enabling automation. The original client correlation ID is preserved; degraded Hub feedback snapshots have their own bounded first-decision lifetime. Queue → Steer / Send now browser transport loss and 5xx show persistent page-local unconfirmed guidance and read-only recovery.

### Migration

Strict workspace payload consumers must regenerate for revision 27 and preserve the unconfirmed marker explicitly. Do not treat an uncertain action as a failed draft to resubmit. Hub revision remains 11; personal preference endpoints are additive. Policy production and compact touch integration are implemented. The degraded-receipt correction changes no public body/response fields or policy authority.

## Hub 11 / Workspace 26 - Unreleased (personal chat preferences)

Compatibility: additive

### Changes

- `hubGetPersonalChatPreferences` and `hubUpdatePersonalChatPreferences` read/save the authenticated account's chat preference across its Hub devices and workspaces, independently of operator/workspace/device state. The closed version-1 contract uses compare-revision writes; stale saves return 409 with only that account's current state. Responses are no-store.
- Missing records default ON; corrupt/unreadable/unsupported persisted state is unavailable and never silently resets saved OFF. Cookie mutations require same origin; caller-selected identity is not supported.

### Migration

None. These are new operations; existing wire contracts and revision identities are unchanged. Automatic dispatch integration is separate from preference persistence.

## Hub 11 / Workspace 26 - Unreleased

Compatibility: breaking (workspace)

### Changes

- Background task payloads can carry `stateUncertain`: retain known content but do not treat it as current execution evidence or authorize a worker stop. The schema also includes the existing child-inspection, usage, and foreground-task fields.
- `resultId` identifies one provider notification across pending, delivered and recovered forms. `toolUseIds` links multiple launcher calls to one worker occurrence; keep their individual task/cost rows without counting each alias as another worker.
- The internal session-child mutation `POST …/conversations/:id/background {requestId}` requests native parent-wide backgrounding of all eligible blockers, including shells; known acceptance is `{accepted:true}`, not a count. Capability `background-blocking-work` gates the operation.
- Background and V2 worker-stop operations retain ambiguous dispatched outcomes as `operation_outcome_unknown`/409. Accepted and unknown receipts are in memory only, retained up to 15 minutes after settlement, subject to earlier count/byte eviction. Adapter recreation or process restart loses them. An old request ID beyond retention can dispatch anew; clients must not automatically replay unknown operations on reconnect or reload.

### Migration

Strict workspace consumers must regenerate against revision 26, preserve uncertainty explicitly, and recover state read-only after an unknown operation. Internal child routes remain excluded from the public Hub API. Hub revision stays 11.

## Hub 11 / Workspace 25 - Unreleased

Compatibility: breaking (workspace)

### Changes

- `QueuedMessage` gains a required `delivery` (`steer` or `queue`) and an optional `paused` (`true` when present). A `queue` message is held by the workspace until the running turn ends; a `steer` is pending with the agent, which delivers it into its running turn at the next step boundary. Only a conversation whose agent declares the new `steering` capability can carry a steer. A paused entry is pending but nothing delivers it on its own: a held message behind a cancellation or a staged revert, or a steer enqueued before the conversation last went idle.
- The `conversation.queue` event's `change.kind` gains `steered`, `switched`, `paused`, and `resumed`. Its `queued` list, and a conversation snapshot's `queued`, are in delivery order: steers first in enqueue order, then held messages in submission order.
- Two new agent capabilities can appear in a chat status: `steering` (OpenCode 2.x) and `send-now` (OpenCode 2.x and Claude Code). OpenCode 1.x declares neither.
- Internal session-child routes under the excluded `/s/{workspaceId}/api/*` family change with this build: the prompt mutation accepts an optional `delivery` and reports `pending` plus `delivery` instead of `held`; `PATCH …/queue/{messageId}` switches a pending message's delivery; `POST …/queue/{messageId}/send-now` sends it now; the existing `DELETE` also withdraws a steer. They stay outside the public contract.

### Migration

Strict workspace live-payload consumers must regenerate against workspace revision 25: `QueuedMessage` is closed, so a revision 24 validator rejects every pending message for its `delivery`, and a closed `change.kind` enum rejects the four new kinds. Label pending messages by `delivery` and present `paused` ones as waiting; treat the list order as the delivery order. A consumer that offers queue actions should offer them only where the conversation's agent declares the capability behind them (`steering`, `send-now`). The Hub revision remains 11.

## Hub 11 / Workspace 24 - Unreleased

Compatibility: breaking (hub, workspace)

### Changes

- The document topic now carries `DocumentUpdate`: a snapshot with discovery state, epoch, and revision, followed by path-specific patches and independent repository freshness updates.
- File revisions identify saves independently of modification time. The Hub supplies coherent snapshots to joining or behind subscribers.
- Snapshots retain the latest eligible edit revision for Follow catch-up without replaying it after unrelated repository refreshes.
- Workspace startup can report indexing before its inventory is complete. Same-build document rendering and Git provenance requests are independent; the internal recovery and provenance routes remain excluded from the public workspace API.
- Commit-log entries are documented as `CommitLogEntry` and gain `committedAtMs`, the commit time in epoch milliseconds. `relativeTime` remains, but it no longer advances between repository changes, because an identical repository result is not republished.

### Migration

Hub live-stream consumers must accept the document topic's snapshot-or-patch protocol under Hub revision 11. Workspace payload consumers must update to workspace revision 24 and apply a patch only when its epoch and predecessor match their current state. Resubscribe for a snapshot on a gap. Use file revisions to invalidate preview caches, and treat indexing as an incomplete inventory. Render commit ages from `committedAtMs` rather than `relativeTime`. The Hub envelope shape and other topics are unchanged.

## Hub 10 / Workspace 23 - Unreleased

Compatibility: breaking (workspace)

### Changes

- `ConversationItem` gains `context_window`, a data-only window observation with source and freshness. It changes the context meter's denominator without replacing its token count. `assistant_message` and `context_report` can carry a matching `contextKey`; reports can carry window metadata too.
- `ConversationInventoryEvent.catalogs` carries agent-scoped catalog revisions. A changed revision asks a connected client to re-read that agent's catalog, including newly discovered context limits.

### Migration

Regenerate strict workspace live-payload clients for revision 23. Do not render `context_window` as a message. Join it to usage by execution identity when present, preserve model/window variants, and repaint when the limit or its source changes. Label estimates and cached observations; an unavailable limit is not a full window. The Hub revision remains 10. Model-list provenance and availability catalog revisions are internal same-build workspace fields.

## Hub 10 / Workspace 22 - Unreleased (agent accounts)

Compatibility: additive

### Changes

- New `Hub agent accounts` operations manage the Hub machine's chat-agent logins: OpenCode providers and the Claude Code account. `GET /api/hub/agent-accounts` (`hubGetAgentAccounts`) reports each agent's login state, the login methods it offers with their extra fields, and the logins in progress. The POST operations log in with a key (`hubConnectAgentAccountKey`), start a browser or device-code login (`hubStartAgentAccountLogin`), finish it with a pasted code (`hubSubmitAgentAccountCode`) or with the address a loopback redirect landed on (`hubSubmitAgentAccountRedirect`), cancel it (`hubCancelAgentAccountLogin`), log out (`hubLogoutAgentAccount`), and switch the active credential (`hubActivateAgentAccountCredential`).
- Logins are written to each agent's own store on the Hub machine, so they apply to every workspace, every Hub user, and the agents' own tools there. The Hub keeps no agent secret, and no response carries a key, token, code, or pasted address. Errors from these operations use `AgentAccountError`, whose optional `field` names the input concerned.
- A pasted redirect address is requested only when it is `http:` on a loopback host with the port and path of the attempt's own callback, and the Hub follows no redirect from it.
- Conversation `notice` items may carry two new `code` values. `login-failed` marks a turn that failed because the agent's login is missing, expired, or refused, with the agent's own words as `message`. `reauthenticating` is the one item an agent occupies while it signs in again mid-session. `code` was already an open string, so the schema is unchanged.

### Migration

None. The operations are new and existing operations are unchanged. A client that presents notices by `code` can offer a way to log in on `login-failed`; one that does not keeps showing it as an error notice.

## Hub 10 / Workspace 22 - Unreleased

Compatibility: breaking (workspace)

### Changes

- `PermissionItem` gains an optional `sourceToolId`: the `tool` item the permission belongs to (`tool:<call id>`), set when the agent names the call it is asking about. OpenCode 2.x names it on every tool permission through the request's `source`. An MCP tool's permission names no resource of its own; a `*` resource and a `*` save pattern are all the wire carries for such a call. With the reference, a client can show the arguments of the call the permission would allow, read from that tool row, which the conversation already holds before the request arrives.
- `PermissionItem` gains an optional `mcp` (`PermissionMcpTool`: `server`, `tool`): the MCP server and tool an action names, resolved by the agent against the servers it reports. A client can then say `MCP github › create_issue` where the wire says `github_create_issue`; the `action` stays what a persistent approval installs.

### Migration

Strict workspace clients must regenerate against workspace revision 22: `PermissionItem` is closed, so a revision 21 validator rejects the new fields on every permission that carries them. A client that renders permission cards should, for a pending permission whose `resources` are empty or only `*`, look up the `tool` item named by `sourceToolId` in the same conversation and show its `input` where the choices are; when the field is absent, the newest not-yet-completed `tool` item whose `name` equals the permission's `action` is the call being asked about. The Hub revision remains 10.

## Hub 10 / Workspace 21 - Unreleased

Compatibility: breaking (Hub)

### Changes

- `POST /api/hub/worktrees/preflight-delete` no longer refuses a checkout just because it has tracked changes, untracked files or ignored files. When nothing else blocks, its `ok: true` answer carries `localData`: for each category present (`tracked`, `untracked`, `ignored`), the entry count and up to five sorted checkout-relative sample paths, plus one `fingerprint` of the complete set of entries. A path with a trailing `/` is a whole folder and stands for everything inside it.
- `POST /api/hub/worktrees/delete` accepts an optional `localDataFingerprint`, the preflight's fingerprint echoed back as the acknowledgement of exactly the disclosed data. The Hub re-verifies it at every recheck, up to the moment before Git runs. A missing acknowledgement while local data exists is refused as `local-data`; a set that changed since preflight is refused as `local-data` with `retry: refresh`, since only a new preflight can succeed; a malformed value is refused as `invalid-input`. Nothing is removed in any of these cases.
- The acknowledgement never overrides a Git lock, a nested worktree, an initialized submodule or nested repository, a Git operation in progress, external activity, uncertain identity or ownership. There is no client-facing force: the Hub may pass Git at most a single force, only for acknowledged tracked or untracked data, never the double force that overrides a lock. The branch is always kept.

### Migration

Strict Hub clients must regenerate against Hub revision 10: `WorktreeDeletionPreflight` is closed, so a revision 9 validator rejects the new `localData` field. A client that does not send `localDataFingerprint` keeps today's behavior: a checkout with local data is refused as `local-data`, now at `delete` rather than at `preflight-delete`, so a preflight `ok: true` is not by itself a promise that deletion will proceed. To delete such a checkout, show the disclosed data, get the user's explicit acknowledgement and send the fingerprint; on a `local-data` refusal with `retry: refresh`, run the preflight again and review. The workspace payload revision remains 21.

## Hub 9 / Workspace 21 - Unreleased

Compatibility: breaking (Hub)

### Changes

- The live stream's `WorkspaceActivity` gains a required `finished` boolean, held per caller: the Hub observed the workspace working, it has since gone quiet, and the caller has not viewed its chat since. The Hub watches every running workspace from the moment it starts, whether or not any page is open, and keeps the fact across a restart.
- `WorkspaceActivity.working` now also covers an agent's live background work after its turn ended, not only a turn in flight.
- A new Hub operation, `POST /s/{workspaceId}/api/activity-viewed` (`hubAcknowledgeWorkspaceActivity`, 204), reports that the caller has the workspace's chat in view and clears `finished` for that caller on every device.

### Migration

Strict Hub clients must regenerate against Hub revision 9: the `WorkspaceActivity` object is closed, so a revision 8 validator rejects the new `finished` field on every activity event. A client that shows the activity summary should send `hubAcknowledgeWorkspaceActivity` while it has a workspace's chat in view, or `finished` stays set for that user until the session stops or work starts there again. A client that read `working` as "a turn is in flight" should now read it as "the agent is doing something", since a workspace holding only background work also reports it. The workspace payload revision remains 21.

## Hub 8 / Workspace 21 - Unreleased

Compatibility: breaking (workspace)

### Changes

- `ConversationStatus` gains `scheduled`. No turn runs and nothing executes, but the agent's session holds one or more future turns it scheduled for itself. Prompting stays possible. Only agents declaring the new `scheduled-wakeups` capability report it, which today means Claude Code. When the session also holds live background work, the status is `background`.
- A new `scheduled_wakeup` conversation item follows one scheduled wakeup through its life. A `pending` row carries the cron `schedule`, whether it is `recurring`, and the workspace's `nextFireAt` reading. It then becomes `fired` (a one-shot, with `firedTurnId`), `cancelled` because the agent removed it or the user cancelled it or released the session, `paused` because the session ended but the agent will rebuild it (a cron) when the conversation runs again, or `lost` because the session ended and the schedule with it. A paused or lost row carries a `message` that says so. A recurring wakeup stays `pending` across its fires. A conversation opened without a live session lists its paused wakeups.
- A cancelled wakeup stays cancelled. Claude Code rebuilds a session's crons when the session resumes; the workspace blocks the fires of the ones the user cancelled, without a model call, and no turn, status change, or notification follows a blocked fire.
- `user_message` items gain optional `origin` (`wakeup`) and `wakeupId`. Such an item is the prompt a fired wakeup submitted, and it opens that wakeup's turn. The user did not type it, and clients must not present it as theirs.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 21. `ConversationStatus` is a closed enum, the `ConversationItem` union is closed, and `user_message` is a closed object, so a revision 20 validator rejects the `scheduled` status, the `scheduled_wakeup` item, and `origin`/`wakeupId` on the conversation topic. A consumer that cannot present the scheduled state should treat `scheduled` like an idle conversation, where prompting works, and should skip unknown item types instead of failing the event. The Hub revision stays 8.

## Hub 8 / Workspace 20 - Unreleased

Compatibility: breaking (Hub)

### Changes

- A published worktree operation family serves the complete Git worktree lifecycle as JSON: `GET /api/hub/worktrees` (inventory) and `POST /api/hub/worktrees/{fetch,create,open,preflight-delete,delete,register,forget}`. It is the Hub's only worktree transport — the in-workspace picker and the Hub dashboard both drive it through one client dialog — so every caller, browser or not, runs over the same service and the same safety rules and no client can reach a weaker check. A refusal is a completed request and answers 200 with `ok: false` and a sanitized error; HTTP statuses report transport problems only. Creation never takes a destination — the Hub computes `<main-folder>.worktrees/<safe-branch-folder>` — deletion requires `confirm: true`, forgetting a workspace is itself the authorization to stop its own Uatu sessions first (there is no `stop: false` variant), the branch is always kept, there is no force anywhere in the family, and there is no operation-progress poll in this contract. `fetch` is one explicit, credential-aware remote fetch that reports refs whether or not it succeeded, carrying no server-side draft. `preflight-delete` is a read-only check of the one blocker that would refuse a deletion, or whether proceeding needs the caller's explicit stop authorization. `register` covers both retrying a Uatu-created checkout that outlived a failed registration and registering an external tree for the first time, told apart by the service's own pending state rather than anything the caller says.
- Hub state adds optional repository, parent, branch, provenance and availability fields, plus `worktreeApi` — the origin-rooted path of the published JSON family, present only when the Hub serves worktree operations — and a boolean `createWorktree` on a main checkout that can host linked worktrees. Neither publishes a server-rendered worktree URL; the picker and dashboard derive their behavior from the field's presence and the JSON family alone. The live stream adds the cursor-free `worktrees` topic, with an inventory invalidation on subscription, reconnect and committed changes.

### Migration

Strict Hub clients must regenerate against Hub revision 8. The state objects are closed, so revision 7 validators reject the new optional fields. Accept the new `worktrees` envelope topic and subscription variant. On invalidation, fetch authoritative inventory without changing the selected workspace or conversation. The workspace payload revision remains 20.

## Hub 7 / Workspace 20 - Unreleased

Compatibility: breaking (Hub)

### Changes

- `PUT /api/hub/notifications` accepts an optional `allWorkspaces` boolean (default `false`). When true, the device receives its selected event categories from every workspace the login can reach, including workspaces registered after the enrollment was saved; the Hub evaluates the rule at event time rather than expanding it into a list. `workspaceIds` remains required and is stored as the explicit selection the rule overrides, so turning the rule off restores it.
- The `device` object in `NotificationState` gains a required `allWorkspaces` boolean reporting the stored mode.

### Migration

Strict Hub clients must regenerate against Hub revision 7: the `device` object is closed, so a revision 6 validator rejects the new field on every `GET` and `PUT /api/hub/notifications` response. Clients that never send `allWorkspaces` keep their current behaviour. A Hub downgraded below this revision ignores the stored flag and sends from each device's explicit `workspaceIds` only, until the device is saved again on an upgraded Hub.

## Hub 6 / Workspace 20 - Unreleased

Compatibility: breaking (workspace); additive (Hub)

### Changes

- Added `GET`, `PUT`, and `DELETE /api/hub/notifications` for device push enrollment, preferences, and removal. Device enrollments follow their authenticated login session and selected workspaces. The API never returns push endpoints or private keys.
- A task `tool` item's `usage` changes meaning. It was the subagent's whole child session, with every subagent beneath it added in; it is now what the subagent spent on the task that row represents — the messages it produced answering that task's prompt — and nothing else. A subagent handed a further task (OpenCode's `task_id` continuation) is one `childConversationId` on several rows: those rows used to restate the session's total, so a sum over rows counted the subagent once per task, and they now state one task each and sum to the session.
- Task `tool` items gain optional `descendants`: the subagents launched beneath the row, at any depth, as a flat ordered list of `SubagentLine` objects (`id`, `parentId`, `description`, optional `subagent`, `conversationId`, optional `model` and `usage`). Each line's `usage` is that task's own spend, and `parentId` names the row or an earlier line.
- `assistant_message` usage carriers gain optional `agent`: the agent that produced the message, as the provider names it (OpenCode: `build`, `plan`, `compaction`, or a subagent's kind).

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 20: `tool` and `assistant_message` items are closed objects, so a revision 19 validator rejects `descendants` and `agent` when present. A consumer that totals a conversation's cost must now add each task row's `descendants[].usage` to the row's own `usage` — subagents launched by subagents are no longer folded into their launcher's figure — and must stop treating rows that share a `childConversationId` as separate subagents: they are one subagent's tasks. With both changes, carriers plus rows plus lines count every priced message exactly once. Group carriers by `agent` to itemize the main agent's spend; treat an absent `agent` as unnamed rather than as a distinct agent.

The notification operations require no client migration. Operators enabling Web Push configure `notifications.contact` with a valid `mailto:` address or HTTPS contact URL. Existing devices opt in through notification settings.

## Hub 6 / Workspace 19 - Unreleased

Compatibility: breaking (Hub)

### Changes

- The `hubCookie` session cookie is named for the port of the request's `Host`. It is `uatu_hub` at the scheme's default port and `uatu_hub_<port>` otherwise, so `uatu_hub_4701` for a Hub reached at `127.0.0.1:4701`. Login sets, every request reads, and sign-out clears the cookie under that name. Hubs reached on different ports of one host, as through local port forwards, no longer overwrite each other's session. Bearer authentication and Hubs at a default port are unchanged.

### Migration

Cookie clients of a Hub at a non-default port must present and clear the port-named cookie. A bare `uatu_hub` is ignored there. A client that writes the cookie by name from a natively held session id (UatuCode Desktop before this revision) gets 401 from web views on such a Hub until it derives the name the same way. Browsers sign in once more. Clients of a Hub at a default port, and every bearer client, need no change.

## Hub 5 / Workspace 19 - Unreleased

Compatibility: breaking (workspace)

### Changes

- `tool` and `command` conversation items gain optional `completedAt`, the provider-reported terminal timestamp in Unix epoch milliseconds. Live updates and history carry it when available. Unknown times remain absent.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 19. These item objects are closed, so revision 18 validators reject the optional field when present. Display the time only for a terminal status; pending or running items must not receive a completed label from a stale timestamp. Do not substitute creation time, duration, receive time, or silence for an absent completion time.

## Hub 5 / Workspace 18 - Unreleased

Compatibility: breaking (workspace)

### Changes

- `TokenUsage` gains an optional `costUsd`: what the message cost in USD, where the agent prices its messages. OpenCode reports one per assistant message; it rides the message's usage record on the live stream, on snapshots, and on the subagent attribution mirrored onto the launching `tool` item. It is not a token component — token sums leave it out — and absent means unpriced, which is not zero.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 18: `TokenUsage` is a closed object, so a validator built from revision 17 rejects a usage record carrying `costUsd`. A consumer that sums the conversation's cost should count each `assistant_message` usage record once, by item id, since a message restates its cumulative figure while it streams; treat an all-zero sum as "no price known" rather than free.

## Hub 5 / Workspace 17 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- The `notice` item's rate-limit codes are data for the composer, not timeline content. `rate-limit-warning` and `rate-limit-rejected` carry the conversation's current rate-limit standing and are never rendered as a row, the same contract `context_report` has with the context readout.
- The standing occupies one item id for the conversation's life. It is upserted as the standing begins and changes, keeping the `createdAt` of the moment the conversation entered it, rather than a new item per reported event.
- `rate-limit-cleared` is removed. A standing that ends is retired with `item.remove` for that id — a state that ended, not a further event to record.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 17. Treat a notice coded `rate-limit-warning` or `rate-limit-rejected` as data, never as a timeline row: read the newest one as the conversation's standing and present it wherever the client shows plan or quota state, with its `resetsAt`. Expect one such item per conversation rather than one per event, and expect `item.remove` for its id when the standing ends; a client that waited for a `rate-limit-cleared` notice must treat the removal as the clear. Clients that ignore the codes and keep drawing the notices keep working, but will show the standing restated where this revision shows it once.

## Hub 5 / Workspace 16 - v0.7.0

Compatibility: breaking (workspace); additive (Hub)

### Changes

- The Hub API is now the whole public contract. The workspace API under `/s/{workspaceId}/` left it: every `workspace*` operation except the two personal-state operations, the `workspaceState`, `workspaceChat`, `workspaceChatConversationInventory`, and `workspaceSearch` streaming channels, and the terminal WebSocket. Those routes are the internal protocol between the Hub, the workspace child, and the web client shipped in the same build. `exclusions.yaml` lists them as `workspace-api` and `direct-child-api`.
- `workspaceGetPersonalState` and `workspacePatchPersonalState` (`GET` and `PATCH /s/{workspaceId}/api/personal-state`) stay public, as Hub operations. The Hub stores personal state and answers these requests itself, without proxying them to the child, so `hubApiRevision` now versions them. Their operation IDs, path, authentication, and schemas are unchanged.
- Added `hubStreamLive` (`GET /api/hub/live`), one Server-Sent Events connection per client. Each `live` event is an envelope `{ ws, topic, key?, cursor, event }` for one of four topics. `document` carries `WorkspaceState` snapshots, `inventory` carries `ConversationInventoryEvent`, `conversation` carries one conversation's `ChatEvent`s, and `activity` carries a `WorkspaceActivity` summary (`running`, `working`, `awaiting`) for every workspace the caller may access. Each subscription has its own cursor, and the `ready`, `resync`, and `unavailable` signals affect one subscription only. The `live` channel in `streaming.yaml` defines the protocol.
- Added `hubUpdateLiveSubscriptions` (`POST /api/hub/live/{streamId}/subscriptions`), which adds and removes subscriptions on an open stream without reconnecting.
- The Hub no longer proxies `/s/{workspaceId}/api/events`, `/s/{workspaceId}/api/chat/conversations/events`, or `/s/{workspaceId}/api/chat/conversations/{conversationId}/events`. It answers them, and the new internal `/s/{workspaceId}/api/activity`, with `410 Gone`, `Cache-Control: no-store`, and a JSON body whose `replacement` is `/api/hub/live`.
- The workspace revision now versions the workspace payloads the live stream forwards: `WorkspaceState`, `ConversationInventoryEvent`, `ChatEvent`, and `ChatResyncEvent`. Their schemas did not change in this revision. `HubWorkspace.workspaceApiRevision` still reports the revision each workspace's child speaks.
- `uatu serve` and `uatu watch` are no longer user commands. `uatu hub` runs UatuCode, and the workspace child the Hub starts is internal.

### Migration

Workspace clients have no public contract at workspace revision 16. A client that followed workspace streams through the Hub moves to the live stream:

- Replace `/s/{workspaceId}/api/events` with `GET /api/hub/live?ws={workspaceId}` and a `document` subscription. Each `data` event carries the same `WorkspaceState` the old `state` event did.
- Replace `/s/{workspaceId}/api/chat/conversations/events` with an `inventory` subscription on the same stream.
- Replace `/s/{workspaceId}/api/chat/conversations/{conversationId}/events` with a `conversation` subscription keyed by the conversation id. The old `cursor` query parameter or `Last-Event-ID` becomes the subscription's `cursor`. The old `resync` event arrives as a `resync` signal whose `data` is the same `ChatResyncEvent`.
- Open one stream per client and change its subscriptions with `hubUpdateLiveSubscriptions` rather than opening a connection per topic. After a transport error, open a new stream and present every retained cursor in `subs`.
- Replace `uatu serve` and `uatu watch` with `uatu hub`, and reach workspaces through the Hub. `docs/SELF-HOSTING.md` has the bootstrap steps.

The other workspace routes, meaning documents, search, chat mutations, and terminals, have no public replacement in this revision. They keep working for the web client the Hub serves, which ships with the child in the same build. Validators of the forwarded payloads can keep their workspace revision 15 schemas, since only the transport changed. Clients of the personal-state operations need no change.

## Hub 5 / Workspace 15 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- `permission` items gained optional `alwaysPatterns`: what the persistent approval (`approved-session`) will authorize, in the owning agent's own syntax (OpenCode `git status *`, Claude Code `Bash(git status:*)`), kept apart from `resources`. Empty means the agent supplied nothing reusable; absent means it did not say. A client that shows the persistent choice should show these before sending it.
- The `workspaceChat` streaming channel's event union reflects the same shape.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 15 and admit `alwaysPatterns` on permission items (the item schema is closed, so a revision-14 validator rejects it). Clients that ignore the field keep working once their validators admit it.

## Hub 5 / Workspace 14 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- `ConversationStatus` gained `retrying` and `compacting`: live-turn states with a name (the agent is waiting to retry a failed API request, or compacting its context); both return to `running` when the turn resumes.
- `notice` items gained optional `code` (`rate-limit-warning`, `rate-limit-rejected`, `rate-limit-cleared`, `refusal-fallback`) and `resetsAt`, so a surface can react to a standing rate limit beyond showing the message.
- `reasoning` items gained optional `label` for recalled context ("Recalled from memory") rendered in place of the model's own thinking.
- `context_report` gained optional `plan` (`PlanUtilization`: five-hour and seven-day window utilization and reset times), reported only where the login has plan limits.
- The `workspaceChat` streaming channel's event union reflects the same shapes.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 14. Treat `retrying` and `compacting` as live statuses (offer Cancel, hold a new prompt), admit `code` and `resetsAt` on notices, `label` on reasoning items, and `plan` on context reports (an empty plan means the login reports no windows; an absent one means the report does not speak to the plan, so the previous plan stands). Clients that ignore the new fields keep working once their validators admit them; a client that maps unknown statuses to "working" needs no change.

## Hub 5 / Workspace 13 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- Added the capability-gated, idempotent `workspaceStopChatTask` operation (`POST …/tasks/{taskId}/stop`), offered by agents declaring the new `background-tasks` capability.
- The timeline gained the `background_task` item: one task the agent runs in the background, updated in place from start to settling (`running`, `completed`, `failed`, `stopped`) with its progress and summary. A running task is listed by the composer; a settled one is a timeline row.
- `ConversationStatus` gained `background`: no turn is running but the agent still holds live background work; prompting is possible.
- `tool` items gained optional `elapsedMs`, the agent's own elapsed time for a tool still running without output.
- The `workspaceChat` streaming channel's event union reflects the same shapes.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 13. Treat `background` as a non-live status that still accepts a prompt, render `background_task` items (running ones as a live list with a stop control where the agent declares `background-tasks`, settled ones in place), and admit `elapsedMs` on tool items. Clients that ignore the new status, item, and field keep working once their validators admit them.

## Hub 5 / Workspace 12 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- `ChatAgent` gained optional `permissionScopeNote`: the sentence a permission card shows under its persistent-approval choice, stated by the owning agent in its own terms. Capabilities gained `custom-model-id` (the agent runs any model id the user types; an unlisted `model` on a prompt is passed through verbatim).
- The timeline gained two data-only items: `context_report` (the agent's own statement of window occupancy — total, window, categories) and `compaction` (where the agent compacted its context, with before/after figures). Neither is a message; `context_report` feeds the context readout like the empty-markdown usage carrier does.
- `QuestionItem` gained optional `source` (`dialog` | `elicitation`), `intro`, `link`, and opaque `schema`: a tool-driven dialog or an MCP elicitation brokered as a question, answered and rejected through the existing question operations.
- The `workspaceChat` streaming channel's event union reflects the same item shapes.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 12. Accept the new optional `permissionScopeNote` on the agent object and render it as the card's scope line when present; treat `context_report` and `compaction` items as data (one feeds the context readout, the other renders as a marker), never as message bubbles; and render a question carrying `source` with its `intro` and `link`. Clients that ignore the new fields and item kinds keep working once their validators admit them.

## Hub 5 / Workspace 11 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- Chat became multi-agent. `workspaceChatStatus` now answers per-agent availability (`{ agents: [{ agent, availability }] }`), `workspaceRetryChat` takes a required body naming the agent and answers that agent's status, and the models, modes, and commands reads take a required `agent` query parameter.
- `ConversationSummary` gained required `agent`; conversation ids are agent-qualified (`<agentId>:<providerConversationId>`) on every operation and event.
- The timeline gained the `task_progress` item; permissions gained optional `plan`, `choices`, and `choiceId` (agent-provided approval intents); questions and commands are unchanged.
- `ChatModel` gained optional `detail`, `default`, and `resolvesTo`; `ChatMode` gained optional `default` — an agent may declare its recommended defaults, presented as the active choice while the conversation has not chosen.
- The `workspaceChat` streaming channel's event union reflects the same item and summary shapes.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 11. Read availability from the `agents` array (a single-agent deployment still answers one entry), send the owning agent on retry and on catalog reads, treat conversation ids as opaque qualified strings, and accept the new closed-object fields on models, modes, permissions, and summaries. Clients that ignore declared defaults keep working; the delegation presentation simply remains.

## Hub 5 / Workspace 10 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- Added capability-gated, idempotent `workspaceRevertChatConversation` and `workspaceRestoreChatConversation` operations. They set or advance the suffix boundary directly from a canonical user-message id rather than requiring repeated one-step mutations.
- `ReversibleHistoryState` gained required `revertedMessages`, an oldest-first list of hidden user turns used to render restore-through controls. `/undo` and `/redo` remain one-step shortcuts over the same boundary.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 10 and accept required `revertedMessages` on every reversible-history state. Clients that expose selected revert or restore send a `messageId` from the visible timeline or current `revertedMessages` list respectively; a stale or inapplicable target answers `409`.

## Hub 5 / Workspace 9 - v0.7.0

Compatibility: breaking (workspace)

### Changes

- Added capability-gated, idempotent `workspaceUndoChatConversation` and `workspaceRedoChatConversation` operations. Both accept a client `requestId` and return the operation outcome, current reversible-history state, and an optional restored composer draft for the invoking client.
- `ConversationSnapshot` gained optional `reversibleHistory`, `ChatCommand.kind` gained `local-operation`, and `ChatResyncEvent.reason` gained `conversation-rewritten`.
- The `reversible-history` capability declares support for local `/undo` and `/redo`; those commands never use ordinary prompt or provider-command operations.

### Migration

Strict workspace Chat consumers must regenerate against workspace revision 9 or accept the new closed-object fields and enum variants. Clients may ignore reversible history unless the agent declares the capability. Clients that implement it must preserve local composer drafts when another client triggers a `conversation-rewritten` resync.

## Hub 5 / Workspace 8 - v0.6.1

Compatibility: additive (workspace)

### Changes

- Added `workspaceStreamChatConversationInventory` (`GET .../chat/conversations/events`): an authenticated SSE stream whose `inventory` event carries only `{type: "conversation.inventory"}`. The initial event and every later invalidation tell clients to refetch the authoritative conversation list; the stream has no replay cursor or mutation-specific payload. Additive, so the revision pair did not move; v0.6.0 does not serve this route.

### Migration

None.

## Hub 5 / Workspace 8 - v0.6.0

Compatibility: breaking (Hub and workspace)

### Changes

- `HubWorkspace` gained required `displayName`: a mutable human-facing label (trimmed, 1-64 visible characters, not unique) separate from the immutable stable id and folder path. Existing registrations receive a basename-derived default at migration; ids, `/s/<id>/` URLs, personal state, and assignments are unchanged.
- `HubState` gained optional `workspaceDefaults` reporting the configured and effective default workspace parent with an availability flag.
- `BrowseResult` directory entries gained required `displayName` (null for unregistered directories) and `running`, so clients can offer Add workspace, Start, or Open per row without extra requests.
- Added `hubConfigureWorkspace` (`POST /api/hub/workspaces/configure`): registers an existing folder with a display name, authentication host defaults, signing default, and an explicit `start` intent defaulting to false. Registration and all requested assignments commit as one coherent result; a failed explicitly requested start preserves the configured stopped workspace and is reported in `startError`.
- Added `hubCreateConfiguredWorkspace` (`POST /api/hub/workspaces/create`): creates one visible child folder under an absolute parent without replacement, runs `git init`, and registers it stopped with its configuration. Failures after initialization retain the repository and report `retainedPath` for retry through the configure operation.
- Added `hubUpdateWorkspaceDisplayName` (`POST /api/hub/workspaces/{workspaceId}/display-name`), valid while running or stopped; only the label changes. 400 is reserved for name validation; a registry persistence failure of a valid name is a documented retryable 500. It documents `409` for the same reason the other registered-state mutations do: a recovery journal records whole registry entries, display name included, and recovery restores them verbatim, so a rename admitted while one is pending would report success and then be silently reverted at the next restart. The check runs inside the workspace lifecycle operation, so a concurrent folder rename or removal cannot journal between it and the update.
- Credential assignment mutations (`hubAssignCredential`, `hubUnassignCredential`, `hubDeleteCredential`, `hubAssignWorkspaceCredentials`) and `hubStartWorkspace` answer `409` while a pending onboarding journal awaits Hub recovery, so recovery can trust its recorded pre-commit assignment state and a partially configured workspace cannot start. The unassign operation's inventory now also lists its documented `409`.
- `WorkspaceOnboardingResult` gained optional `recoveryRequired`: a configuration that committed but whose recovery journal could not be cleared reports the preserved stopped workspace with this field set, keeping `startError` reserved for explicitly requested start failures.
- Added `hubGetWorkspaceDefaults` / `hubUpdateWorkspaceDefaults` (`/api/hub/settings/workspace-defaults`): a Hub-wide optional default workspace parent validated as an existing direct non-symbolic-link directory. It seeds create, clone, and pathless browse locations and never restricts where workspaces register; null clears it.
- `CreateCloneJobRequest` gained `displayName`, `retainedAuthentication`, `signing`, and explicit `start` defaulting to false. The clone credential is never retained as a workspace assignment implicitly; `retainAssignment` remains as the explicit legacy form of retention. A successful clone without requested start now finishes as a registered stopped workspace.
- `CloneResult` (streaming) `succeeded` gained required `running`; `start-failed` gained optional `workspaceId` identifying a preserved stopped workspace whose configuration committed before the start failed.
- The legacy `hubCreateWorkspace` operation is retained as a compatibility shorthand with its historical start-by-default behavior and basename-derived display name.
- `WorkspaceAction` gained optional `recoveryRequired`, emitted only by `hubCreateWorkspace`: a registration that committed but whose recovery journal could not be cleared answers `200` with the registered workspace and this field, rather than an error that would falsely read as "nothing was registered" while retries are fenced until the Hub restarts. The workspace is stopped and `running` is false — the commit fails before its start step, so a start requested by the same call was never attempted and is left for the client to retry after recovery.
- `hubStartWorkspace` now documents `409`: starting a workspace is refused while a folder mutation journal awaits recovery, because the registry may still point at a path recovery has to move or restore and the child would carry that workspace's credentials and personal identity into whatever now sits there. The check runs inside the workspace lifecycle operation, so a concurrent folder rename or removal cannot journal between the check and the start. This is additive — a start with no pending journal answers exactly as before.
- `FolderName` now publishes the invisible-name rule the Hub already enforces: Unicode format characters (Cf — the zero-width family, the bidi embedding and override controls, the BOM, and the tag characters) are rejected alongside path separators and control characters, so a name that renders blank or displays a path it does not occupy is contract-invalid instead of an undocumented `400`. The pattern is a Unicode-mode expression, as JSON Schema requires, so its `\p{Cf}` escape reaches the format characters above the BMP as well and the published rule is exactly the one the Hub applies. `CreateCloneJobRequest.folderName` documents the same bar for a checkout name, including that a blank value derives it from the clone URL.
- `FolderName` now rejects the whole Unicode control category rather than only the C0 range and DEL: the C1 controls U+0080–U+009F are invisible for the same reason and were previously accepted by both the pattern and the Hub, so a name carrying one created a directory whose rendered name was not the one requested. This narrows documented acceptance for names no client can have relied on; the published pattern and the Hub predicate remain exactly equivalent, and the display-name rule was already this strict.
- The chat composer can attach images to a prompt. Added `workspaceUploadChatAttachment` (`POST .../chat/conversations/{conversationId}/attachments`): one PNG, JPEG, GIF, or WebP image per multipart request (field `file`, 10 MiB cap), sniffed from the bytes and stored outside every watched root; the response's `ChatAttachmentStored.id` is what later requests reference. The mutation is origin-protected.
- Added `workspaceGetChatAttachment` (`GET .../chat/attachments/{attachmentId}`), serving a stored image's bytes under the workspace's chat authorization. Only workspace-issued identifiers resolve; anything else answers `404` without filesystem interpretation.
- `ChatPromptRequest` gained optional `attachments`: up to 8 `{id, name, mimeType}` references to previously uploaded images, submitted with the text as one message. `text` may now be empty when `attachments` is non-empty — an image-only prompt is valid (and `QueuedMessage.text` may be empty for such a message). Bytes never ride the prompt request. A reference the workspace has not stored, attachments on a slash command, or an empty text with no attachments answer `400`.
- `UserMessageItem` and `QueuedMessage` gained optional `attachments` (`MessageAttachment` references): held messages keep their attachments and deliver them under the configuration frozen at submission, and replayed user messages restate theirs. A replayed attachment whose reference could not be recovered carries no `id`; clients render it as a labeled placeholder.
- `ChatModel` gained optional `imageInput`, reporting whether the model can see image attachments; absent means not reported, which clients treat as no.

### Migration

Strict Hub consumers must regenerate against Hub revision 5: accept required `displayName` on workspaces and browse entries, required `running` on successful clone results, and optional `workspaceDefaults` on Hub state. Clients that relied on clone jobs starting a session must send `start: true`; clone completion without it ends on a stopped registered workspace. New onboarding flows should prefer `hubConfigureWorkspace`/`hubCreateConfiguredWorkspace` over the legacy registration operation.

Strict workspace chat consumers must regenerate against workspace revision 8: the closed response objects for user message items, queued messages, and models gained optional properties (`attachments`, `imageInput`), so validators built from revision 7 reject conversation snapshots, chat events, and model listings produced by revision 8. Request producers need no changes — every new request field is optional, and existing prompts remain valid.

## Hub 4 / Workspace 7 - v0.6.0

Compatibility: breaking (workspace)

### Changes

- A prompt submitted while its conversation is running is now held in a workspace-owned queue instead of being delivered to the agent mid-turn as a steer. `ChatPromptAccepted` replaces required `delivery` (`steer` | `queue`) with required boolean `held`: `held: true` identifies a queued message whose `messageId` is the removal handle, `held: false` a dispatched prompt whose `messageId` is the provider message id.
- Added `workspaceRemoveQueuedChatMessage` (`DELETE .../chat/conversations/{conversationId}/queue/{messageId}`), removing a message the workspace still holds so it is never delivered. Removal of an already-delivered message answers `409`. The mutation is origin-protected and idempotent under the client `requestId`.
- `ConversationSnapshot` gained optional `queued`: the held messages in submission order, so a client joining or reloading mid-run presents the same queue as one that watched it build.
- `ChatEvent` gained the `conversation.queue` variant, restating the whole held queue after each change (`held`, `removed`, or `delivered`) on the ordered, replayable event stream.
- Held messages are delivered one at a time, in submission order, when the running turn ends on its own. Cancelling the active turn leaves the queue paused: nothing is delivered until the next accepted prompt submission, which joins the back of the queue and resumes delivery from its head.
- The held queue is bounded per conversation (20 messages, 256 KiB of held text). A submission that would exceed the bound answers `429` without altering the queue, and the prompt operation documents that status.
- The queue removal, cancel, and permission operations now document the `413` an oversized request body always produced; the question operation already declared it.

### Migration

Strict workspace chat consumers must regenerate against workspace revision 7: read `held` instead of `delivery` on prompt acceptance, accept the `conversation.queue` event variant, and accept optional `queued` on conversation snapshots. Clients that steered a running turn must queue instead; there is no steer delivery in revision 7.

## Hub 4 / Workspace 6 - v0.6.0

Compatibility: breaking (Hub)

### Changes

- `CredentialToolName` now includes `ssh`; managed workspace and selected-clone SSH commands use its validated absolute path.
- `UnassignCredentialRequest` gained optional `stop`. `stop: true` stops the workspace session and removes the assignment in one workspace lifecycle operation, so a concurrent start cannot land between the stop and the removal. This is additive for request consumers.
- Unassigning a credential from a workspace whose session is running now returns `409` unless the request carries `stop: true`: the running child retains its projected credential configuration and the Hub-side helper serves tokens by id, so a catalog-only removal would report a revocation that is not in effect.
- Added `hubAssignWorkspaceCredentials`, which replaces selected authentication and signing defaults atomically under the workspace lifecycle queue and stable credential-lock ordering. The Hub settings page no longer performs client-side rollback after a partial pair.
- `CreateCloneJobRequest` and `CloneJobInput` remain closed at runtime as documented. Clone input responses and native login responses, including authentication and CSRF failures before dispatch, carry `Cache-Control: no-store`.
- SSH unlock accepts an empty passphrase for an unencrypted key. OpenPGP unlock and key-generation passphrases remain nonempty.
- Credential inventory returns one unavailable readiness result for a credential whose readiness probe fails instead of failing the whole inventory request.

### Migration

Strict credential-tool consumers must regenerate against Hub revision 4 or accept the new `ssh` enum value. The optional `stop` unassignment field and paired assignment operation are additive and require no migration. Clients may send an empty unlock passphrase only when unlocking an SSH credential.

## Hub 3 / Workspace 6 - v0.6.0

Compatibility: breaking (Hub)

### Changes

- `HubWorkspace` now requires `credentialAssignments`, containing deduplicated public credential names in separate `authentication` and `signing` arrays. Empty arrays mean the workspace has no assignments. Assignment presence does not imply that a credential is enabled, unlocked, or otherwise usable.

### Migration

Strict Hub state consumers must regenerate against Hub revision 3 or add the required closed `credentialAssignments` object and its two required string arrays. Consumers deciding whether to warn about missing assignments must test both arrays for emptiness and must not treat a non-empty array as proof that startup will succeed.

## Hub 2 / Workspace 6 - v0.6.0

Compatibility: breaking (Hub and workspace)

### Changes

- Added authenticated Hub credential management operations for public credential metadata, public-key export, SSH/OpenPGP generation and import, token creation, unlock/lock, enable/disable, advisory workspace assignment, readiness tests, confirmed deletion, and credential-tool configuration and probes. Public DTOs are closed and omit private keys, passphrases, token values, and reusable agent credentials.
- `CreateCloneJobRequest` gained optional `credentialId` and `retainAssignment` fields. A selected compatible credential controls that clone's normal Git authentication; `retainAssignment: true` requires `credentialId` and records the assignment only after successful workspace registration. This is additive for request consumers.
- `HubWorkspace` now requires `credentialRestartRequired`, matching the boolean already returned by `GET /api/hub/state`. It reports whether assignment changes need a running workspace restart before its generated credential configuration is current.
- Added `ConversationConfiguration`, with optional `model`, `mode`, and `variant`; `variant` requires `model`. `ConversationSnapshot` now requires `configuration`, and `ChatPromptAccepted` now returns the accepted effective `configuration`.
- Added replayable `conversation.configuration` and `conversation.updated` `ChatEvent` variants for effective configuration and conversation-summary changes.
- Added the capability-gated `workspaceRenameChatConversation` operation: `PATCH /s/{workspaceId}/api/chat/conversations/{conversationId}` accepts an idempotency `requestId` and a title that is trimmed, non-empty, and at most 200 UTF-8 bytes. It returns the updated conversation summary. Unsupported or conflicting renames return `409`; unknown conversations return `404`.
- Added `conversation-rename` to the recognized positive `ChatAgent` capabilities.

### Migration

Strict workspace consumers must regenerate against Workspace revision 6 or widen their closed schemas before connecting. Snapshot decoders must accept and require `configuration`; prompt-acceptance decoders must accept and require `configuration`; stream decoders must accept `conversation.configuration` and `conversation.updated`. Configuration fields are optional, and absence means unknown or agent-controlled: clients must not substitute the first offered model, mode, or variant. A `variant` is only valid together with `model`. Capability-aware clients should expose rename only when `conversation-rename` is declared, send a unique `requestId`, and enforce the 200 UTF-8-byte trimmed-title limit rather than a 200-character limit. Clients that reject unknown event variants or newly required response fields are incompatible with revision 6. Strict Hub state consumers must regenerate against Hub revision 2 or add the required `credentialRestartRequired` boolean to their closed `HubWorkspace` schema. The credential operations and optional clone request fields otherwise remain additive.

## Hub 1 / Workspace 5 - v0.6.0

Compatibility: breaking (workspace)

### Changes

- `ChatModel` gained optional `variants` (the reasoning variants the model advertises, e.g. `high`/`xhigh`) and `contextLimit` (the model's context-window size). `ChatPromptRequest` gained an optional `variant` naming how the selected model should reason; a request carrying `variant` MUST also carry `model` — a variant names an effort of a model, and pairing them keeps validation independent of server-side memory of the conversation's current model. The `variants` capability joined those a `ChatAgent` may declare.
- `PermissionItem` gained an optional `diff`: the unified diff a file-edit permission would apply, when the agent attaches one (OpenCode reports it on the permission's `metadata.diff`). It is absent for a permission with nothing to show — a command, a fetch.
- New `TokenUsage` schema: what a message spent, component by component. Every component is optional, and an absent one means the agent did not report it — which is not the same statement as zero. Each provider message's usage is carried exactly once on a dedicated `assistant_message` item whose id is `usage:<provider-message-id>` and whose `markdown` is empty; it is a hidden data carrier, not a message bubble or content part. The carrier's optional `model` names the model that reported it, so clients can keep context percentages paired with that model's window after another model is selected. The `tool` item gained an optional `usage` and `model`, which on a `task` tool describe the subagent's own session — the model it ran and the tokens it consumed, aggregated from that child session and mirrored onto the row that launched it. The `context` capability joined those a `ChatAgent` may declare; it governs whether either figure is reported at all.

### Migration

A workspace client that validates conversation items against a closed schema must accept the new optional `diff` on permission items, the new optional `usage` and `model` on assistant-message items, and the new optional `usage` and `model` on tool items, or it will reject an otherwise valid timeline. A client presenting assistant messages must suppress the empty-markdown `usage:<provider-message-id>` carrier as a bubble while still consuming its usage data. Clients that ignore unknown properties need no change. No existing field changed meaning, type, or nullability. Window occupancy is `input + cacheRead + cacheWrite`; `output` is what came back rather than what occupies the window, so a client that adds it to the fill will overstate it. When a usage carrier has `model`, its context percentage uses that model's `contextLimit`, not a different model selected for a future prompt.

## Hub 1 / Workspace 4 - v0.6.0

Compatibility: breaking (workspace)

### Changes

- Renamed `workspaceListChatAgents` to `workspaceListChatModes`, and its route from `GET /s/{workspaceId}/api/chat/agents` to `GET /s/{workspaceId}/api/chat/modes`. The response envelope key changed from `agents` to `modes`, and the item schema `ChatAgent` was renamed to `ChatMode`. The operation always listed OpenCode's Build/Plan ways of working, which this API now calls **modes**; **agent** now names the program Chat talks to.
- `ChatPromptRequest`'s optional `agent` property was renamed to `mode`, for the same reason. It still carries a mode name such as `build`.
- `ChatAvailability`'s `ready` variant gained an optional `agent` object — the new `ChatAgent` schema — carrying the agent's `id`, its display `name`, and the `capabilities` it declares. Capabilities are declared positively: a capability appears in the list or the agent does not have it. There is no `false` and no `unknown`. The capability list is open: a client MUST ignore a name it does not recognize rather than reject the agent, so a later revision can add a capability without another breaking change.

### Migration

A workspace client that lists ways of working must call `/api/chat/modes` and read the `modes` key; the `agents` route and key are gone, not deprecated. A client that sends a mode with a prompt must rename the request property from `agent` to `mode`; the accepted values are unchanged. A client that validates `ChatAvailability` against a closed schema must accept the new optional `agent` on the `ready` variant, or it will reject an otherwise valid status. Clients that ignore unknown properties need no change for that last item. A client SHOULD present a control only when the agent declares the matching capability, and MUST treat an absent capability as unsupported rather than as an error or an empty result.

## Hub 1 / Workspace 3 - v0.6.0

Compatibility: breaking (workspace)

### Changes

- `PermissionItem` and `QuestionItem` gained an optional `conversationId` naming the conversation that owns the request. It differs from the containing conversation when a subagent's request is surfaced in the conversation that launched it, and answers are addressed to the owner so exactly one reply reaches OpenCode however many places displayed the request.

### Migration

Workspace clients that validate conversation items against a closed schema must accept the new optional `conversationId` on permission and question items, or they will reject an otherwise valid timeline. Clients that ignore unknown properties need no change. A client that answers a request MUST address the owning `conversationId` when present, rather than the conversation it is displaying; answering the displayed conversation for a surfaced subagent request will be refused as a stale request. No existing field changed meaning, type, or nullability.

## Hub 1 / Workspace 2 - v0.6.0

Compatibility: breaking (workspace)

### Changes

- `ChatAvailability`'s `unavailable` variant gained an optional `diagnostics` object carrying the evidence needed to diagnose a failed OpenCode startup: resolved executable, executables shadowed on `PATH`, version, probed endpoint, elapsed time, probe count, the last probe's classified outcome, and OpenCode's captured stdout and stderr. It never contains the ephemeral OpenCode server password.
- Added `workspaceRetryChat` (`POST /s/{workspaceId}/api/chat/retry`), which discards a cached Chat startup failure and starts OpenCode again. Adding an operation is additive on its own.

### Migration

Workspace clients that validate `ChatAvailability` against a closed schema must accept the new optional `diagnostics` property on the `unavailable` variant, or they will reject an otherwise valid response. Clients that ignore unknown properties need no change, and the property is absent whenever there is nothing to report. No existing field changed meaning, type, or nullability.

## Hub 1 / Workspace 1 - v0.6.0

Compatibility: initial

### Changes

- Captured the existing Hub, proxied workspace, SSE, NDJSON, terminal REST, and terminal WebSocket behavior as the initial experimental contract.
- Added authenticated workspace chat status, model inventory, conversation inventory, snapshot, mutation, and replayable SSE operations. Prompt requests can select an available model and acceptance can include a provider-updated conversation title. This is additive; existing clients require no migration.
- Added authenticated slash-command discovery. Recognized leading slash prompts execute OpenCode commands, skills, or compaction while unknown and malformed slash text remains an ordinary prompt. This is additive; the prompt request and response contract is unchanged.

### Migration

None. This is the first published contract and makes no compatibility claim for earlier undocumented builds.
