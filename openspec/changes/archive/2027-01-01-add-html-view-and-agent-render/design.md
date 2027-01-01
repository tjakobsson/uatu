# Design

## Context

See proposal.md for motivation and the specs for required behavior. The
relevant current state:

- **Classification.** `.html`/`.htm` classify as `text` through
  `languageForName` (`src/document/languages.ts:30`). `.svg` is `binary` and
  shown as an inert `<img>`, which media-zoom's "SVG media stays inert"
  requires. `render-dispatch.ts` forces every kind except Markdown and
  AsciiDoc to `source`.
- **Preview mounting.** Rendered HTML is inserted straight into `#preview`
  (`src/preview/mount.ts:323`). Find, media zoom, anchors and the outline all
  read that DOM. Freshness is guarded by `documentRevisionKey`,
  `createDocumentLoadGuard` and `presentedFile`.
- **Workspace file delivery.** `resolveStaticFileRequest`
  (`src/server/static-files.ts`) applies the deny, ignore and realpath policy.
  `staticFileResponse` sets no CSP or CORS headers. The chat-visual responses
  (`VISUAL_CSP`, `visualResponse`) are the precedent for sandboxed responses.
- **Renderers.** Markdown uses micromark, whose events carry line positions,
  followed by `hast-util-sanitize`. AsciiDoc uses `@asciidoctor/core` without
  `sourcemap`, followed by its own sanitizer. Both sanitizers strip unknown
  `data-*` attributes. `hast-util-from-html` (parse5) is a runtime
  dependency and keeps source positions.
- **Agents.**
  - Claude Code: `query()` options are built at
    `src/chat/claude/provider.ts:1950-2000`. `canUseTool` brokers every
    permission. Guidance arrives through a `SessionStart` hook returning
    `additionalContext`. The installed `@anthropic-ai/claude-agent-sdk`
    0.3.335 exports `createSdkMcpServer` and `tool`. `mcpServers` and
    `allowedTools` are not used yet.
  - OpenCode 2.x: `@opencode/client` 2.4.4 exports `connectClientMcp`
    (WebSocket `/api/experimental/client-mcp`). Handlers receive
    `{sessionID}`, and tools appear as `<name>_<tool>`. Guidance goes
    through the inline config's presentation instructions file.
  - Antigravity passes `mcpServers: []` to ACP. OpenCode 1.x MCP config is
    server-wide.
- **Live channel.** The browser holds one SSE stream (`/api/hub/live`) and
  only visible pages hold it. Nothing travels from the server to the browser
  expecting a reply. The closest pattern is pending interactions: an event on
  the conversation stream, answered by a POST, settled once
  (`src/chat/pending-interactions.ts`).
- **Composer.** Drafts are per conversation behind
  `ComposerDrafts.write(id, text)` (`src/chat/ui.ts:2155`). Touch mode shows
  Preview and Chat as separate tabs.
- **Coordination.** `add-chat-as-unit` plans a `uatu-chat` MCP server with
  the same per-agent wiring and a 10 s request timeout. This change builds
  that wiring once.

## Goals / Non-Goals

**Goals:**

- Isolation comes from browser primitives (opaque origin through the CSP
  `sandbox` directive and the iframe `sandbox` attribute), not from cleaning
  up HTML.
- One page route serves the preview frame, "Open in new tab" and agent
  rendering, so all three share one security story.
- One agent-neutral tool registry; each provider adapts it to its transport.

**Non-Goals:**

- Find inside the rendered HTML frame. The spec defines an explicit fallback. The
  find shortcut still works with focus inside the frame: the bridge claims
  Ctrl/⌘+F (⇧ for project search; never Ctrl+F on a Mac, where it is the
  page's own) and posts a `find` message with the modifiers only, bound to the
  load id and validated like the rest; the host replays it as the same
  keydown on Uatu's page with the preview as the active surface.
- Split layouts for HTML documents.
- Uatu tools for OpenCode 1.x and Antigravity.
- A headless browser on the server. The user chose rendering in their tab.
- Images from non-Uatu tools are kept by the same normalization fix, but
  no other tool-specific presentation is added.
- Interacting with the agent's render page from Watch.
- Zoom, the outline and in-page anchor handling inside rendered HTML.

## Decisions

### D1. The `html` document kind

Add `"html"` to `DocumentKind` and classify `.html`/`.htm` as html ahead of
the text fallback. `render-dispatch` honors `rendered` for html. Its rendered
payload carries no inline HTML: it returns `{kind: "html", view: "rendered",
frameUrl}`, where `frameUrl` is the token route URL for the document. Source
and Diff keep the existing code path.

*Alternative considered:* keep `text` and add a `renderable` flag. Rejected
because view availability already keys on kind in `view-mode.ts` and
`mount.ts`, and a flag would scatter the rule. This is the breaking payload
change named in the proposal.

### D2. The token route `/html-view/<token>/<root>/<path>`

- **Token.** The session mints an unguessable token per view (32 random
  bytes, as `mintSessionToken`), bound to one watched root and one mode, in
  an in-memory table. A view is the preview frame, a new-tab link, or a render page. Each
  accepted request slides its expiry to one hour after that request. The table
  is bounded (oldest-idle evicted at 256 entries) and empty after restart.
  Authenticated browser code obtains tokens from the document payload's
  `frameUrl` or a mint endpoint; the preview re-mints on refusal and reloads.
  An expired token on a navigation request gets a small "link expired, reopen
  it from Uatu" page; on subresources, 404.
- **Path.** `<root>` is the watched root's stable index or slug, so relative
  URLs resolve within one root.
- **Resolution.** Delegate to `resolveStaticFileRequest`, so deny, ignore and
  containment rules are shared, not copied. Allow only `GET` and `HEAD`.
  Use the watched `documentPath` for index lookups and wrapper-relative URLs,
  even when a symlink makes the resolved disk path different.
- **Headers:**
  - `Content-Security-Policy: sandbox allow-scripts; default-src <token-path>
    'unsafe-inline' 'unsafe-eval' data: blob:`, which limits network requests
    governed by CSP to the token path. Spell out both HTTP and HTTPS sources for that host and
    path: WebKit rejects scheme-less sources for fetches from an opaque origin;
  - in scripts-disabled mode, `script-src 'nonce-<per-response>'` admits only
    the injected bridge tag; page scripts, inline handlers and `eval` are
    blocked while the bridge keeps marking and rendering working; nested
    documents and objects (`frame-src`, `child-src`, `object-src`) are
    limited to the token path, where they get the same scripts-off policy,
    and `worker-src 'none'`;
  - in external mode, the `default-src` list is widened to `* data: blob:
    'unsafe-inline' 'unsafe-eval'`;
  - `X-Content-Type-Options: nosniff`, `Referrer-Policy: no-referrer`, and
    `Cache-Control: no-cache`;
  - `Access-Control-Allow-Origin: *` without credentials, so the opaque-origin
    frame can read its own assets into a canvas for screenshots.
- **Modes** are a path segment (`/html-view/<token>/<mode>/<root>/<path>`,
  mode ∈ `w`, `x`, `wn`, `xn` for workspace-only or external, with `n` for
  scripts disabled), so assets inherit them. The browser picks the segment
  from the per-file device preferences and mints a token for that mode; a
  request in any other mode is refused, so a page cannot reopen itself in a
  looser one.
- **HTML responses only:** the server injects the bridge script tag and the
  source-line attributes (D4). A file that is not valid UTF-8 is annotated
  byte for byte (read and written as latin1) and served without a charset, so
  its own declaration decides. The same splice removes every authored
  `referrerpolicy` attribute and rewrites a `<meta name="referrer">` to
  `content="no-referrer"`, so markup cannot lift the route's `no-referrer`
  and send the token URL to a third party.
- **Hub.** `classifySessionPath` gains a class for this prefix. The Hub
  forwards it without its cookie check, with no CSRF, and only for `GET` and
  `HEAD`. The session authorizes by the token. A stopped or unknown
  workspace, or a non-canonical spelling of a slug, gets the same answer as
  a refused token (one builder in `session-contract/`), so anonymous probes
  cannot tell which workspaces run.
  The new private exception is recorded in `api/exclusions.yaml`.

*Alternatives considered:*

- `srcdoc` with inlined assets: relative assets break.
- Cookie auth: a sandboxed frame sends no `SameSite` cookies for its
  subresources.
- A separate port or hostname: strongest isolation, but awkward behind the
  Hub and Tailscale.

**Why the token is safe enough.** It grants read access only to files the
workspace already serves to its logged-in user, under the same policy. It
leaks only through a URL the user copied, and a session restart revokes it.
Each session has its own token.

### D3. Iframe sandbox

The preview frame uses `sandbox="allow-scripts"`: no `allow-same-origin`,
forms, popups or top navigation. Combined with the CSP `sandbox` header, the
page has an opaque origin wherever it is opened. Uatu never adds
`allow-same-origin` together with `allow-scripts`.

The embedding Uatu page sets `frame-src 'self'` for Preview and agent render
frames. An external link or script cannot navigate either frame to another
origin, even when external resources are allowed. No tab opens on its behalf.
The separate tab the user explicitly opens has no embedding page.
When the frame changes documents, discard pending asset reloads for the
previous document without cancelling a change to the user's switches.

### D4. Source lines and the bridge script

- **HTML.** Parse with `hast-util-from-html` for positions. Splice
  ` data-uatu-lines="start-end"` into each element's start tag at its offset,
  so every other byte is preserved. The page text is not re-serialized.
  Inject `<script src="<token-path>/__uatu/bridge.js">` as the first child of
  `<head>`, or at the start of the document when there is no `<head>`.
- **Markdown.** A post-pass over micromark events maps each block-start token
  to its line range. Emit `data-uatu-lines` on block elements, and allow that
  one attribute in `markdownSanitizeSchema` for every tag.
- **AsciiDoc.** Load with `sourcemap: true`. A tree processor adds the
  start line of each block, and the end comes from the next sibling's start.
  Emit it as an attribute the sanitizer allows. Asciidoctor's first-match
  rules mean the allowance must be added to each existing per-tag rule.
- **The bridge (`bridge.js`)** is bundled from `src/preview/frame-bridge/`
  and served from the token route. It talks to the parent only through
  `postMessage`, and the parent accepts messages only from its own frame's
  `contentWindow`. It handles:
  - selection reporting, and `clear-selection`, which empties the page's
    selection once its quote is taken (like every command, bound to the
    load id; the host sends it only to the bound load and never queues it
    for the next document, which has no selection to clear). Each reported
    selection carries an id the frame assigns; `clear-selection` names it,
    and the frame clears only while the selection it reported under that id
    is still the page's, so text selected after the quote was taken stays;
  - the element picker (highlight overlay, element path, line lookup through
    the nearest `[data-uatu-lines]`), with presses and clicks captured so
    page handlers do not run. Its marked set lives in the frame; every change
    posts the whole set (`marks`, at most 10 elements, each validated like a
    selection), and `picker-clear` empties it;
  - scroll capture and restore across reloads;
  - external-resource block reports from `securitypolicyviolation` events;
  - render commands (D7).
- **Load binding and leave detection.** Every message carries the load id of
  one document, and the host sends only to the load whose `ready` came last.
  A document with the bridge brings one `ready` and one frame `load` event,
  in either order (a cross-process frame gives no ordering), and a load
  restored from the back/forward cache says `restored` with no `load`. A
  frame `load` event names no document, so counts alone cannot tell a load
  left by a page without the bridge (a missing file, Uatu's own stopped
  page) from the next workspace page's own load. Counting therefore only
  decides when commands wait. A `load` still unpaired after 1 s makes the
  host ask: a `probe`, the one command the bridge answers whatever load id
  it carries, reaches whichever document the frame shows by then, and a
  bridge there answers `present` under its own load id, which binds the
  channel and clears the stale count. Another unpaired `load` while a probe
  is out probes again. Only a probe unanswered for 0.5 s retires the channel
  as a page outside the workspace. The probe tells the page only that a
  bridge is being looked for; a page could already forge `ready` itself.
- **Followed links.** A link followed inside the frame navigates it to
  another page in the root; the bridge reports that page's path with its
  resources. The host (`preview/html-frame.ts`) keeps the header naming the
  opened file and adds "Showing <path> · Back"; Back mints the opened file
  again in the frame's modes, scroll reset. "Open in new tab" mints for the
  page shown. Only loads the host started restore the kept scroll, so a page
  reached by a link starts at its top. Quotes already carry the page's path
  from the bridge; review mode's grouping and outdated check and the
  agent-viewing badge read the page shown from `currentHtmlFramePage()`.
- **Trust.** Page scripts can forge bridge messages. The worst outcome is a
  wrong quote in a draft the user reviews, or a wrong render result. Neither
  crosses the sandbox. Message payloads are validated by schema and length.

### D5. Quotes, selection and review mode

- **Rendering.** One pure module (`src/preview/quote.ts`) formats a quote:

  ```
  In `docs/page.html` lines 42–57 (`main > section.pricing > h2`):
  > Choose your plan
  ```

  It is unit-tested for shortening and missing lines. Several picked
  elements make one combined quote, from the same module, with the path once
  and each element in document order:

  ```
  In `docs/page.html`, 2 elements:

  Element `main > section.pricing > h2`, lines 42–57:
  > Choose your plan

  Element `p#lede`, line 58:
  > Plans for every team.
  ```

  A combined quote takes at most 32 KiB of UTF-8 (half the 64 KiB chat
  prompt limit, leaving room for the user's words): element text is
  shortened in steps (1200, 600, 300, 150, 80 characters, keeping start and
  end), and elements that still do not fit are left out with a marker
  naming how many. With the set capped at 10 elements, the marker needs
  element paths near their 1024-character bound.
- **Picking.** One engine (`frame-bridge/picker.ts`) runs in this page's DOM
  for Markdown and AsciiDoc and inside the frame for HTML; its rules are a
  pure module (`frame-bridge/mark-set.ts`) shared by both. A press moving
  less than 8 px is a click or tap and toggles one element (a tap inside a
  marked element removes that element); a longer drag draws a box that marks
  the blocks it covers. The candidates are the visible, non-zero-size
  elements below the picking area's root that have a box of their own:
  anything not `display: inline`, `contents`, `none` or `table-cell`, plus replaced media
  (`img`, `svg`, `video`, `canvas`, `iframe`, `picture`, `object`, `embed`,
  `math`), so paragraphs, headings, list items, quotes, `pre`, tables and
  rows, figures and, in HTML, any block or flex/grid box count, while links,
  emphasis and inline code do not (their paragraph is the unit) and Uatu's
  own overlay is skipped. A candidate counts when the box overlaps it
  horizontally by any amount and at least half of its height lies inside
  the box vertically. A counted element is marked when it has no candidate
  inside it, when the box covers it from top to bottom, or when none of the
  candidates inside it counts; a counted container that is only partly covered
  defers to the counted elements inside it, so a huge wrapper is never marked
  just because half of it is covered. Only the outermost of the marked
  elements stay. The old rule (entirely inside, with edges snapping to the
  area's content edge) could not mark a paragraph from a press in its
  middle; it is gone with its snap, since any horizontal overlap now
  reaches a full-width block. Taps and boxes build up one set of at most 10 elements in which
  no element contains another. A mouse drag draws a box at once. A
  finger or pen keeps scrolling while the picker is on (browsers pan with a
  stylus too), so reading and marking mix; a touch or pen press held 350 ms without moving 8 px starts box mode (a 72 px ring
  around the press point, wide enough to show around a fingertip, and
  `navigator.vibrate?.(10)`, which iOS lacks). A long press released in
  place marks nothing.
  Uatu scrolls for the finger itself while picking. The first design left
  panning to the browser and refused `touchmove`s only once box mode
  started; on a real iPhone a long press and drag then scrolled instead of
  drawing. iOS Safari can commit a touch to its own pan before the long
  press fires (it sends `touchmove`s from the first pixel and decides at
  about 9 px), after which `touchmove` is no longer cancelable or the pointer
  is cancelled, and `touch-action` cannot change in the middle of a gesture;
  Chromium's e2e did not show it. So on touch input (`maxTouchPoints > 0` or
  `any-pointer: coarse`) the picking area and everything in it are
  `touch-action: none` while picking (which turns pinch zoom off there, an
  accepted loss), and a non-passive window `touchmove` listener, in place
  from picker start since iOS ignores one added during the touch, prevents
  every `touchmove` aimed inside the area. A drag that moves 8 px before the
  long press scrolls by the finger's move (whole pixels, the fraction carried
  over) and, on release, flings
  on: velocity from the finger's moves in the last 100 ms, measured to the
  lift and capped at 6 px/ms, decaying by 0.998 per millisecond (iOS's
  normal deceleration, half speed in about 350 ms) each animation frame
  until it falls below 0.02 px/ms or nothing can move further. A frame's
  timestamp is when the frame started, which can be at or before the lift;
  such a frame waits for the next rather than stepping nothing, which the
  loop would read as nothing left to move. Any press
  stops a fling, and a tap that stopped one only stops it. A second finger
  ends the press and is otherwise ignored; there is no rubber-banding. Since
  the browser pans nothing while picking, the picker's scroll does what the
  browser's would: on each axis, vertical and horizontal, it moves the
  nearest scroller around the pressed element that can still move in the
  drag's direction (overflow `auto`, `scroll` or `overlay`; the body only
  when its overflow is its own), chaining outward per move and per fling
  frame, and falls back to the picking area's viewport, scrolled on the
  axes its overflow lets the user scroll: the root's, or the body's when
  CSS hands that to the viewport (the root's `visible`), with `visible`
  scrolling and `hidden` or `clip` not. A page that sets
  `html, body { overflow-x: hidden }` to park an off-canvas drawer, or
  locks its scroll under a modal, is not scrolled on that axis while
  picking, as the browser would not; the first version scrolled the
  viewport whatever its overflow and revealed such content. An in-page
  preview scroller that is an element (the preview shell, a split's
  rendered pane, the installed app's body under a clipping root) is read
  by its own overflow. So an app-shell page whose document never scrolls (its
  `<main>` does), a wide table and a code block's `<code>` all scroll by
  touch while picking. The first move past 8 px picks the axes: one when it
  is at least twice as long along it as across, both otherwise, so a
  vertical drag does not jiggle a wide table sideways; the fling keeps
  them. Vertical-only scrolling was the first version, and left such pages
  unscrollable while picking. The chain rules are pure
  (`frame-bridge/scroll-chain.ts`); `picker.ts` reads the DOM. A pen-only device without
  a touch screen keeps `touch-action: manipulation`, so its browser may
  still take a pen drag (cancelling the press). Everything is keyed to an
  attribute and a style element that stopping the picker removes; a
  reloaded frame starts a new document, and a new file or reload ends
  picking.
  A browser can still take the touch after the long press: a long-pressed
  link or image can be lifted for a native drag, which cancels the pointer.
  The touch's own events keep coming until the finger
  lifts, so a touch in box mode whose pointer is cancelled follows its
  `touchmove`s and marks the box at `touchend`; a `touchcancel`, or a
  cancelled mouse or pen box, marks the box drawn so far (`cancelOutcome`
  in `press-rules.ts`). Mouse and touch keep their pointer when it leaves the
  pressed element or the frame (implicit capture, verified in Chromium and
  WebKit), so no explicit `setPointerCapture` is used. The
  press rules, the fling's velocity and decay, and the edge-scroll speed are
  a pure module (`frame-bridge/press-rules.ts`) holding the numbers as named
  constants.
  While picking, the picking area gets `-webkit-touch-callout: none`,
  `user-select: none`, `-webkit-user-drag: none` and `touch-action: none`
  on touch input, `manipulation` otherwise (a style element keyed to an
  attribute on the area, in this page and inside the frame), so a long
  press opens no loupe, callout or drag and a double tap does not zoom; a selection already in the area is
  cleared at picker start, so no selection handles take the touch. A box drag within 40 px of an edge of a scroller's visible part
  scrolls it each animation frame, up to 20 px a frame at the edge: on each
  axis the nearest scroller under the pointer that can still move toward
  that edge, else the viewport. The box keeps its start in the content it
  was pressed on (the pressed element's move, plus its own scroll when it is
  the scroller), so it grows as whichever scroller moves; outlines are
  placed again on every scroll in the document (a capturing window
  listener). In this page the viewport is the rendered pane's nearest
  scrolling ancestor (the preview shell on desktop) or the page (touch mode,
  the stacked layout), its visible part below the sticky preview header and
  above the touch tab bar; in the frame it is the frame's own page. The 24
  px edge allowance stays: it applies to the box in client coordinates at
  release and does not interact with the 40 px scroll zone. The confirm
  bar shows at every size with the count, "Add N to chat" (or, in review
  mode, "Add comment on N", relabelled when review mode changes mid-pick),
  Clear and Cancel; adding ends picking. At 640 px and narrower the bar
  puts its status on a row of its own above the buttons, so the hint and
  count are never cut off; the element path label stays inside the picking
  area and hides while its element is scrolled away. In touch mode the
  bar sits above review mode's sheet while that is open.
- **Sources.** Markdown and AsciiDoc compute quotes from the preview DOM
  directly; HTML through the bridge.
- **Insertion as attachments.** A small `chat` surface function
  (`chat/draft-insert.ts`) attaches each quote to the selected conversation's
  draft as a quote attachment; the draft's text stays what the user typed.
  The composer shows each one as a chip in the attachments strip beside
  staged images (`chat/quote-chip.ts`): file name and place (lines and element
  path, or "N elements"), a button named "Quote from <file>, <place>" that
  opens the full quote read-only in a dialog, and its own remove control.
  The chip has two lines, the file over the place, so neither crowds out the
  other, and "· with note" never shrinks. A long file name or element path is
  shortened in the middle in the label (28 characters; an element path keeps
  its first and last steps), since the end names what was quoted; CSS
  ellipses only catch what still overflows, and the tooltip and accessible
  name keep both whole. Touch mode keeps the chip and its remove control at
  44 px. The
  strip's count names both kinds ("1 image, 2 quotes"). A review sends one
  quote attachment per comment, its quote followed by its note, in document
  order.
- **Sending.** On send the composer sends one plain-text prompt: the typed
  text, then each quote in the order added, separated by blank lines, each
  quote after a `<!-- uatu:quote -->` boundary line (`quotedPrompt` in
  `preview/quote.ts`). Every agent therefore receives plain
  text as before and no agent needs quote support. A message of only quotes
  is sendable. The composer refuses a prompt over `CHAT_PROMPT_BYTES` (64 KiB)
  before clearing anything, naming its size and the limit; there was no
  client size guard before, the route's 413 stays the authority.
- **Storage.** Staged images live only in the page's memory, while the draft
  text is kept in the chat presentation state in local storage (per
  workspace base path, debounced, flushed on `pagehide`). Quotes are kept
  beside the text there (`presentation.quotes`, pruned with the drafts), so
  they survive a reload as the text does, are cleared on submit, and are
  restored with the text wherever a sent prompt returns to the composer.
- **Reading quotes back.** The wire, the agents' histories and Uatu's
  projection keep only the prompt text; Uatu keeps no per-message structure
  for it (images ride as references on `user_message`, quotes do not). So the
  quotes are recognised with one parser beside the formatter
  (`splitQuotedPrompt`): each quote starts after a boundary line, and text
  after it up to the next boundary (a review note) belongs to it. Only a
  boundary followed by a quote in the quote format counts: one typed in the
  agent's own interface and followed by prose stays text. The
  boundary is an HTML comment, so rendered Markdown hides it and the agent
  still reads plain text; recognising quotes by their format alone made a
  quote pasted into the typed text or a note read back as a false chip and
  cut the note short. A line of typed text or a note that is exactly the
  boundary (with any backslashes before it) gains one backslash on send and
  loses it on reading back, so every text reads back as written. A message
  without quotes is escaped, and read back unescaped, only when such a line
  is followed by a quote (escaping changes neither), so a message typed in
  the agent's own interface with a backslashed boundary line reads back as
  typed. The quote's
  header still says where it was taken (`parseQuote`); a backslash or line
  break in a file name or element path is escaped so the header and element
  lines stay one line each.
  Round trips are unit-tested. The timeline's user, pending and queued rows
  render the typed text with the quotes as chips, also for messages replayed
  from an agent's transcript; messages without quotes render as before. Every
  path that returns a sent prompt to the draft (refused send or steer,
  pending Edit, history restoration) splits it the same way, so the quotes
  come back as attachments.
- **No conversation open.** "Add to chat" calls the existing creation path
  (`chooseAgentForCreation` with `lastAgentId` preselected), then attaches the
  quote to the new conversation's draft. A dismissed menu does nothing. The
  chat loads its agents when first shown, which can take seconds, so an add
  arriving before that opens the agent menu at once with a loading row
  ("Loading chat…", a spinner and Cancel) and the sink
  (`createChatDraftSink`'s `wait`) hands that same menu to creation, which
  fills it in place; if a conversation is selected by then, it just closes.
  While loading, a press outside the menu does not dismiss it (the user has
  nothing to choose yet and a stray click must not drop the quote); Cancel
  and Escape do. A newer menu dismisses an older one, settling its add as
  nothing added, rather than leaving it waiting.
- **Confirmation.** After an add the preview shows "Added to chat" with
  **Open chat** (desktop) or **Show Chat** (touch). The action is hidden when
  the chat is already the surface in front (`chatSurfaceInView`: the desktop
  panel open, or the Chat tab).
- **Consumed selections.** Taking a selection's quote (Add to chat, or Add
  comment in review mode) clears the selection: this page's directly, an HTML
  page's through the bridge's `clear-selection`.
- **Review comments** live in a dedicated Hub store,
  `src/hub/review-comments.ts`, keyed by user and workspace, persisted in the
  state dir like the worker-dismissal store. It is not part of personal
  workspace state, which is navigation-only, uncapped and last-write-wins.
  - Each comment: `{id, path, lines?, elementPath?, quote, moreAnchors?,
    note, updatedAt}`, at most 4 KB; at most 200 per user and workspace.
    `lines`, `elementPath` and `quote` are the comment's first anchor; a
    comment pinned to several marked elements lists the others, in document
    order, in `moreAnchors` (1 to 9 `{lines?, elementPath?, quote}`), so a
    comment refers to at most 10 places. Keeping the first anchor in the
    comment's own fields keeps every stored single-anchor comment valid and
    lets a reader that ignores `moreAnchors` still see the first place. The
    4 KB limit stays and covers every anchor: the client shortens the quotes
    in steps until the comment leaves 1 KB for the note, and the store
    refuses what still does not fit.
  - Writes carry `expectedRevision`; a stale write gets 409 and the client
    re-reads.
  - Changes, expiry purges included, emit the existing `personal` live
    invalidation so other pages re-read.
  - Comments expire 30 days after `updatedAt`, swept on load, read, write
    and hourly, and removed from the file.
  - The outdated and missing-file flags are computed client-side against the
    current file, the outdated flag per anchor (the comment is flagged when
    any of its quotes moved, and the panel marks which).
  - The panel is per file: the shown file's comments first (flagged), then
    other files' under a collapsed "Other files (N)" by path, without
    outdated flags (they are checked once their file is shown) and each
    with an Open button. "Send to chat" sends and clears only the shown
    file's comments, so a sent review is always one file's, checked against
    what the user is looking at. The sections are a pure rule
    (`reviewSections` in `preview/review-model.ts`). Sending captures the
    note as typed and accounts for pending saves from this tab before
    clearing the sent version. Later local or remote edits stay pending.
  - Hub routes `/api/hub/review-comments?workspace=…&path=…` (GET, PUT with
    revision), same-origin and CSRF protected like other personal routes.
    `path` is the folder the page was served for; a slug now naming another
    folder is refused with `workspace-replaced`.

### D6. The Uatu tool registry (`src/chat/uatu-tools/`)

- **Shape.** An agent-neutral `UatuToolGroup {name, safe, guidance, tools}`.
  Each tool has a Zod input schema and a handler
  `(args, {conversationId, signal}) → {content: (text|image)[], isError?}`.
- **Claude Code.** Per conversation, build one `createSdkMcpServer({name:
  "uatu-<group>"})` per group into top-level `mcpServers`. Handlers close over
  the qualified conversation id. Add `mcp__uatu-<group>__*` to `allowedTools`
  for safe groups, which is checked before `canUseTool`. Append the group
  guidance in the existing `SessionStart` hook.
- **OpenCode 2.x.** Per OpenCode server, call `connectClientMcp({name:
  "uatu-<group>", headers: <existing basic auth>})`. Handlers resolve
  `opencode:<sessionID>` and refuse unknown sessions. No permission rule is
  written: OpenCode's ask for an MCP tool carries only `<server>_<tool>`, so
  a rule matching it would also approve a same-named server Uatu did not
  supply (any server on 1.x, a user's own `uatu-*` server on 2.x). Instead
  the provider answers "once", with no card, an ask that Uatu's own
  connection claims: the exact `<server>_<tool>` of a safe group's tool,
  only `*` resources, while that group's socket is open, and when no
  configured MCP server (`mcp.list`, read fresh, which never lists client
  connections) could own the same action. A configured server named like a
  Uatu group keeps its asks and is reported once; Uatu still connects,
  because configured servers load lazily and a connect-time check would miss
  the collision. Guidance joins the presentation instructions file.
- **Capability.** A new `ChatCapability` value, `uatu-tools`, is declared by
  providers that wire the registry.
- **`add-chat-as-unit`.** It registers `uatu-chat` as a group. Its Hub
  round-trip stays its own concern; the registry only owns delivery to agents
  and conversation identity.

*Alternative considered:* a single `uatu` server with prefixed tool names.
Rejected because per-group servers keep `allowedTools` and approvals
per group, and leave the planned `uatu-chat` name unchanged.

### D7. How the browser carries out render work

- **Request.** A render handler in the session creates a request `{requestId,
  conversationId, user, op, args}` in a settle-once registry modelled on
  `pending-interactions`, and publishes it on a new session SSE stream that the
  Hub broker relays as a workspace-scoped `render` live topic. Every visible
  page of the workspace subscribes to it, whichever conversation it shows.
- **Whose tabs.** The Hub already authenticates every prompt and sends the
  session a signed policy envelope carrying the principal. The session records
  that principal as the conversation's latest prompter (in memory) when the
  adapter admits a prompt, before the agent runs (undone if it is refused;
  not on a cached receipt's replay, nor when a queued message is sent now), resolving a
  subagent's child conversation to its top-level parent. No unsigned
  identity rides a chat action. Render claims and results carry the Hub user
  in a Hub-only `x-uatu-hub-user` header (`src/session-contract/headers.ts`).
  The broker delivers `render` envelopes only to that user's streams, so other
  users' tabs never see the request. It keeps recent unclaimed requests
  (bounded, for the claim timeout) and resends a user's own to a tab that
  reattaches. Without policy trust nobody is recorded,
  and render calls fail with the no-tab error.
- **Indicator before Chat loads.** The chat surface bootstraps only when it
  is shown (the agent runtime starts lazily), so its snapshot cannot be the
  indicator's only source. `GET /api/render/pages` answers the caller's render
  pages from session memory without starting the runtime; `render-indicator`
  reads it at boot for the conversation the surface will select (the stored
  selection, or the one a notice URL names), and again after every render
  request reaching the tab (a few bounded retries, as the page loads), when
  the tab shows again, and when the session says that user's render pages
  changed: the render stream carries `event: render-page`
  (`{conversationId, user}`) whenever a page opens, moves, ends or is taken
  over by another user's tab, and the broker hands that user's live tabs a
  `{type: "render.page", conversationId}` notice on the `render` topic, not
  replayed (a reattaching subscription reads the list again). So a page that
  ends with its tab clears every other tab's badge at once, without polling.
  The first conversation the chat surface shows
  takes over, and the list is no longer read. A tab that never opens Chat and
  has no stored selection shows nothing until it does.
- **Claim.** A tab claims with `POST /api/render/:requestId/claim`. The
  first claim wins, and later claims get 409. The Hub forwards claims and
  results only from the recorded user. Once an open is claimed, older
  unclaimed opens for that conversation cannot replace its holder.
- **Performing tab.** The winner keeps the conversation's render page in a
  hidden, fixed-size iframe outside the layout flow: `inert`, `aria-hidden`,
  never focused, at the viewport size. It loads the token route: HTML
  directly; Markdown and AsciiDoc through `/__uatu/render?path=…`, which
  wraps the Rendered payload with preview CSS; SVG through a wrapper page
  holding an `<img>`. All three wrappers use `wn`: workspace resources only,
  with page scripts disabled. Fragment-only links stay on the wrapper for
  browser and agent clicks; relative assets use the document folder.
  A tab that is hidden or closes drops its page and
  releases it (`POST /api/render/pages/:conversationId/release`, best
  effort), which clears the viewing indicator; the next call reports the page
  lost. A hidden tab claims nothing. When the held page navigates itself to
  another workspace file between calls, the holder reports the new path
  (`POST /api/render/pages/:conversationId/moved`, its claim id and a
  sequence number per claim), and the session publishes it, so the
  indicator and the preview badge follow the page at once. Reports are
  separate requests that can arrive out of order, so the session applies
  only a report numbered above the last one it applied. A result carries
  the number its page had reached when it was made: one made before the
  last applied move settles its call without putting the older path back.
  A page that leaves
  the workspace reports `null`; the session keeps the page held (its next
  call says it left) but publishes no path for it again, whatever a later
  result reports, until the next `render_open`.
- **Result.** The bridge performs the operation and the tab posts the result
  to `…/render/:requestId/result`. Images go up as PNG bytes, capped in size.
- **Later requests** for that conversation carry the claimed tab's claim id,
  so only it answers. If it disappears, the request times out with the
  "render page lost" error.
- **Bounds.** At most 4 render requests in flight per session. Timeouts are
  15 s for the claim and 30 s for the operation.
- **Screenshots.** Taken by `html-to-image` inside the bridge
  (foreignObject into a canvas). Scaled to at most 1568 px on the long edge
  by default, with a 2 MB output cap, scaled down rather than refused.
- **Snapshot.** Walks the accessibility-relevant DOM, so roles, names and
  states, and assigns references valid until the next navigation or reload.
  Each line also carries `<tag#id.class>` when its element has an id or a
  class, so an agent can find the element in the source instead of guessing
  (ids clipped at 40 characters, classes at 24, at most two classes; no other
  attribute value; none for Uatu's own wrapper markup). The hint is for
  reading; references stay the only way to act on an element.
- **Viewing indicator.** Each render result carries the render page's path
  (or `null` when lost). The session publishes it on the conversation's own
  stream as `render.page`, so every tab showing the conversation renders the
  composer chip. `chat/render-indicator.ts` is the one owner of the selected
  conversation's page (conversation, path, and whether this tab holds it);
  it paints the composer chip and the touch Chat tab's viewing mark (a
  hollow ring, apart from the unread and attention dots, plus "agent is
  viewing a page" in the tab's name), and the preview header's "Agent is
  viewing this file" badge (`preview/render-badge.ts`) reads the same state,
  so all three follow the selected conversation and never disagree. The
  badge shows while the page's path equals the previewed document's
  `relativePath`: both are relative to the watched root's folder (a
  single-file root's parent). The page path names no root, so in a
  multi-root session two roots holding the same relative path both show
  it. Only the tab holding the hidden frame offers Watch, beside the chip
  and the badge alike: it moves the frame's presentation into a view-only
  panel (`pointer-events: none`, `inert` contents, scaled to fit), or a
  full-screen sheet in touch mode, without reloading it.
- **Thumbnails.** Normalization keeps image blocks from tool results instead
  of stringifying them (Claude `normalization.ts` `resultOutput`; OpenCode
  v1/v2 tool parts). `ToolItem` gains `images?: {mimeType, data}[]` or a
  `imagesOmitted` flag. The timeline renders thumbnails that open in
  `zoom/`'s shared viewer, behind the existing blob/same-origin guard. Replay
  shows the image where the agent's transcript keeps it, otherwise the
  placeholder.
- **Tool names.** The timeline step and the media viewer's caption name a
  Uatu tool for people: "Render: open", "Render: screenshot". The name comes
  from the registry's naming rule: the group name capitalized, then the tool
  name without its `<group>_` prefix. One pure function
  (`chat/uatu-tools/display-name.ts`) reads both agents' wrappings, Claude
  Code's `mcp__uatu-<group>__<tool>` and OpenCode 2.x's
  `uatu-<group>_<tool>`. It renames only the groups and tools Uatu offers,
  listed beside it (`UATU_OFFERED_TOOLS`, browser-safe, kept equal to the
  registered render group by a unit test): a user's own MCP server that
  happens to be named `uatu-<something>` is not Uatu's and keeps its name.
  A new group or tool is named by the same rule once listed. Antigravity and
  OpenCode 1.x never see the tools. The raw name stays
  on the step's label (`title`, `data-tool-name`) for debugging; any other
  tool, another MCP server's included, renders as before. A title field on
  each registry entry was set aside: the registry lives in the session, and
  carrying a title to the browser would add a field to every tool item on
  the wire and in replay, for names the rule already gives.

*Alternatives considered:*

- The conversation topic: already relayed, but reaches only tabs showing that
  conversation, so render calls fail when you switch conversations.
- Headless Chrome: declined by the user.
- `getDisplayMedia`: real pixels, but a permission prompt per session and
  Chromium-only.

## Risks / Trade-offs

- **HTML scripts can send workspace data over WebRTC.** In Chromium and
  WebKit, CSP does not restrict WebRTC connections made by page scripts.
  Blocking external resources is not network isolation, in Preview or in
  an agent's render frame. **Disable scripts** prevents the page from using
  this channel. Markdown, AsciiDoc and SVG wrappers already disable page scripts.
- [DOM-to-image fidelity is approximate: some CSS such as backdrop filters,
  canvas, video frames and cross-origin fonts may differ] → The result labels
  the capture as DOM-based. The snapshot tool gives a structural view that
  does not depend on pixels. Revisit headless rendering if fidelity
  complaints recur.
- [Render work needs an open, visible tab of the workspace] → A clear error
  with a bounded timeout. The guidance tells agents the tools depend on the
  user's tab.
- [Prompt attribution may be missing for prompts sent before upgrade or by a
  path the Hub does not stamp] → No recorded user means no performer and the
  no-tab error; the next prompt records it.
- [OpenCode client MCP is experimental] → The connection is optional,
  failures produce a diagnostic, and a real-process test pins the behavior.
  It is the same risk `add-chat-as-unit` accepts.
- [A token in URLs can leak through copy and paste] → Read-only, one root,
  one hour idle expiry, the same file policy as the logged-in user, revoked
  on restart, and `Referrer-Policy: no-referrer`, which authored
  `referrerpolicy` attributes and referrer `<meta>` elements cannot lift (the
  server removes or rewrites them). A page script can still set a policy at
  runtime, which needs scripts on.
- [Splicing attributes into HTML could break pages that compare markup
  byte for byte] → Rare. Only start tags change. Source view and Diff show
  the untouched file.
- [Page scripts can forge bridge messages] → Validated payloads. The effect
  is limited to draft text the user reviews and render results. A forged
  `marks` report only changes what the confirm bar would add; nothing is
  added or pinned until the user chooses its action, and a pinned comment
  shows in the panel on the user's devices, can be removed, and is never
  sent without the user's Send.
- [A frame can still leave the token route for a same-origin page] → A
  document without the bridge retires the channel. The parent policy blocks
  cross-origin frame navigation, not navigation in a standalone tab. Only
  open trusted pages separately or allow them to load external resources.
- [Following a link inside a frame keeps the mode the frame was opened in,
  so a file's own switches apply only when it is opened directly] → Holds
  for the user's frame and the agent's render page alike. Switches are per
  file and the destination is in the same root.
- [The render page's claim id is broadcast to all of the prompting user's
  tabs] → The holder rule is enforced per user on the server and per frame
  in the client; nothing crosses to another user.
- [Another client holding the OpenCode server password could attach its own
  client MCP named `uatu-<group>`, which OpenCode does not report] → Its
  asks would be answered like Uatu's. It needs the server's password, which
  only Uatu holds.
- [An unreadable `review-comments.json` leaves the review store unavailable;
  forgetting a workspace then stops at its review cleanup, and the Hub's
  startup recovery of that forget fails until the file is repaired] → The
  same holds for the worker-dismissals store on main; the review store keeps
  parity with it rather than diverging. A fix for both belongs in a separate
  change.
- [Overlap with `add-chat-as-unit`] → The registry is factored to its design
  (names, identity, permissions). Coordinate before either change lands.

## Migration Plan

- Additive except for the `html` kind and the new stream event. Bump the
  workspace payload and stream revisions per `api/CHANGELOG.md` rules, and
  refresh old clients through the bundled-web revision as the chat-visuals
  change did.
- Rollback: reverting returns `.html` to source-only. Device-local
  allowances become inert keys; the review-comment state file is ignored.

## Open Questions

- The exact phone viewport default (390×844 proposed). It can be tuned
  later.
