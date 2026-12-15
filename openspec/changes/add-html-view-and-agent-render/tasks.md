# Tasks

## 1. Dependency approval

- [x] 1.1 Get explicit approval for the DOM-to-image library (approved: `html-to-image`, MIT), then add it and verify `bun install` succeeds and `bun run check:licenses` passes

## 2. HTML kind and the token route (server)

- [x] 2.1 Add `"html"` to `DocumentKind`, classify `.html`/`.htm` as html ahead of the text fallback, and keep `.svg` binary; verify with `src/document/classify.test.ts` cases for `.html`, `.htm`, `.svg` and a `.txt` control
- [x] 2.2 Add the per-view token table (32-byte tokens bound to one root, one-hour sliding idle expiry, 256-entry bound with oldest-idle eviction, empty after restart) and an authenticated mint endpoint; verify with unit tests for minting, sliding expiry with an injected clock, eviction, and wrong-root refusal
- [x] 2.3 Add the `/html-view/<token>/<mode>/<root>/<path>` route in `src/server/routes.ts`, delegating to `resolveStaticFileRequest`, allowing only GET/HEAD, and setting the CSP for each mode (workspace-only or external; scripts disabled admits only the nonce-tagged bridge), with an absolute token-path source derived from the request, plus nosniff, no-referrer and CORS headers, and the "link expired" page for expired navigation requests; verify with route unit tests for a valid file, a relative asset, wrong and expired tokens, denied and ignored paths, POST refusal, and the headers in all four modes
- [x] 2.4 Return `{kind: "html", view: "rendered", frameUrl}` from render dispatch for html documents, keep Source/Diff on the code path, and verify with `render-dispatch` tests for each view
- [x] 2.5 Classify the `/html-view/` prefix in `src/session-contract/paths.ts` so the Hub forwards GET/HEAD without its cookie check, and record the exception in `api/exclusions.yaml`; verify with `paths` tests and a Hub proxy test that a cookieless GET with a valid token reaches the session and a POST is refused
- [x] 2.6 Update `api/openapi.yaml`, the payload revision constants and `api/CHANGELOG.md` for the `html` kind, `frameUrl` and the mint endpoint; verify `api/contract.test.ts` and `api/route-coverage.test.ts` pass

## 3. HTML preview client

- [x] 3.1 Mount rendered html as an `iframe sandbox="allow-scripts"` pointing at `frameUrl`, with revision- and selection-guarded reloads and silent re-mint on token refusal; add the html kind to `view-mode.ts` and `mount.ts` (Rendered/Source/Diff, single layout only); verify with an e2e test in `tests/e2e/html-preview.e2e.ts` at desktop and touch sizes that a page's own CSS and script run, Source shows the text, and an expired token recovers without user action
- [x] 3.2 Add e2e isolation checks: the page cannot read `parent.document`, cookies or local storage, cannot read `/api/` responses, and opening `frameUrl` in a new tab keeps an opaque origin
- [x] 3.3 Add the per-file, per-device "Allow external resources" and "Disable scripts" controls, the blocked-resources notice (from bridge `securitypolicyviolation` reports, after 5.1) and "Open in new tab"; verify by e2e that an other-origin stylesheet is blocked by default and loads after allowing, a page script stops running when disabled while the picker still works (after 5.4), both choices persist across reload, and the new-tab URL uses the current modes
- [x] 3.4 Restore scroll across file-edit reloads through the bridge and discard stale reloads; verify by e2e that editing the file updates the page with scroll kept and that switching documents mid-reload shows the new document
- [x] 3.5 Make the find shortcut in rendered HTML show the "unavailable, switch to Source" bar with the query preserved; verify by e2e
- [x] 3.6 Document the HTML view, sandbox, tokens and both per-file switches in `docs/FILES.md` and the token route in `ARCHITECTURE.md`; verify the documented behavior matches the e2e tests
- [x] 3.7 At 640px and narrower, replace the segmented view control and Wrap button with one corner icon button and a View menu (radio views plus a Wrap checkbox) built from the same chooser state in `view-mode.ts`; verify in `tests/e2e/view-and-layout.e2e.ts` with real taps at 390x844 and that desktop keeps the segmented control, and that the touch-size suites that switch views use `tests/e2e/view-helpers.ts`

## 4. Source line tracing

- [x] 4.1 Emit `data-uatu-lines` on Markdown block elements from micromark event positions and allow the attribute in `markdownSanitizeSchema`; verify with unit tests for paragraphs, lists, headings, tables and fenced code, and that the existing Markdown property tests and render benchmarks still pass with unchanged visible output
- [x] 4.2 Enable `sourcemap` for AsciiDoc and emit block line ranges, allowing the attribute in every relevant sanitizer rule; verify with unit tests on sections, paragraphs, listings and tables
- [x] 4.3 Splice `data-uatu-lines` into HTML start tags from `hast-util-from-html` offsets and inject the bridge script tag (with the per-response nonce), leaving every other byte unchanged; verify with unit tests for documents with and without `<head>`, void elements, comments, CRLF line endings and malformed markup

## 5. Bridge and marking

- [x] 5.1 Build `src/preview/frame-bridge/` into `bridge.js`, served from the token route, with origin-checked `postMessage`, schema- and length-validated messages, selection reporting, scroll capture/restore and CSP violation reports; verify with unit tests for message validation and an e2e test that a forged message from a page script with an invalid payload is ignored
- [x] 5.2 Add the pure quote formatter (`src/preview/quote.ts`) and the composer draft-append function, inserting at the end and placing the caret; verify with unit tests for lines present/absent, element paths and shortening, and a composer test that existing draft text is kept
- [x] 5.3 Add "Add to chat" for text selections in rendered Markdown, AsciiDoc and HTML, with the confirmation that offers to open Chat (desktop) or switch to the Chat tab (touch); with no conversation, open the agent menu with the last-used agent preselected and put the quote in the new conversation's draft, adding nothing if dismissed; verify by e2e at desktop and touch sizes, including the no-conversation path
- [x] 5.4 Add the element picker (hover highlight with element path, click/tap to quote, page handlers suppressed, Escape cancels) for all three kinds; verify by e2e including that a page click handler does not fire while picking
- [x] 5.5 Add the Hub review-comment store (`src/hub/review-comments.ts`): per user and workspace, 200 comments of at most 4 KB, `expectedRevision` with 409 on stale writes, 30-day expiry from last edit, `personal` live invalidation, and same-origin/CSRF-protected GET/PUT routes; verify with unit tests for caps, stale revision, expiry with an injected clock, user isolation and persistence across Hub restart, and update `api/openapi.yaml` and `api/CHANGELOG.md` with the contract tests passing
- [x] 5.6 Add review mode UI (pin comments, list/edit/remove, send as one draft in document order then clear, outdated and missing-file flags, cap refusal message, live refresh across pages); verify by e2e for send, reload persistence, a second page refreshing after a removal, the outdated flag and the missing-file flag
- [x] 5.7 Document marking and review mode in `docs/CHAT.md` with an example quote; verify the example matches the formatter's output
- [x] 5.8 Let the picker build up a set: click/tap toggles an element, a drag (mouse or one finger, which no longer scrolls while picking) draws a box marking the outermost visible elements inside it, at most 10 elements, with the confirm bar at every size adding one combined quote (byte-bounded) or, in review mode, one comment with several anchors (`moreAnchors`, Hub validation, per-anchor outdated flags, API docs); the box and set rules are a pure shared module and the frame keeps its set behind the `marks`/`picker-clear` bridge messages; verify with unit tests for the box, set, quote, protocol and store rules and e2e at desktop and touch sizes for Markdown and HTML (combined quote, box, tap-to-remove, review comment with several anchors, scrolling with the picker off)

- [x] 5.9 Attach marked quotes (selections, element sets, review comments) to the draft as quote attachments instead of draft text: chips in the attachments strip with file and place, a read-only quote dialog, a remove control and a count naming images and quotes; send them as plain text after the typed text with the prompt byte limit checked; keep them with the draft text across reloads and restore them wherever a sent prompt returns to the composer; show sent, pending and queued messages' quotes as chips, also when replayed, through one parser beside the formatter; verify with unit tests for the parse/format round trip, prompt assembly and the composer, and e2e at desktop and touch sizes for adding, viewing, removing, reloading, sending and the timeline chips

## 6. Uatu tool registry

- [x] 6.1 Add the agent-neutral registry (`src/chat/uatu-tools/`) with groups, Zod schemas, handlers receiving the qualified conversation id, and the `uatu-tools` capability; verify with unit tests for attribution, refusal of unattributed calls and result shapes
- [x] 6.2 Wire Claude Code: per-conversation `createSdkMcpServer` per group in top-level `mcpServers`, `allowedTools` for safe groups only, and guidance in the `SessionStart` hook; verify with provider tests that the options carry the servers and allow-list, that a non-Uatu tool still goes through `canUseTool`, and that an actual SDK session reports the server
- [x] 6.3 Wire OpenCode 2.x: `connectClientMcp` per server and group with the existing auth header, session-to-conversation resolution, prompt-free approval of only the asks Uatu's own connection claims (no config rule, which would also match same-named servers), and guidance in the presentation instructions; add a real OpenCode 2.x integration test that a tool call reaches the handler with the right conversation and whether config rules suppress the permission prompt, adding the narrow auto-answer only if they do not; verify connection-failure diagnostics with a unit test
- [x] 6.4 Leave OpenCode 1.x and Antigravity without the capability and verify agent descriptor tests show it absent
- [x] 6.5 Keep image blocks in tool results: Claude `resultOutput` and OpenCode v1/v2 tool-part normalization fill `ToolItem.images` or `imagesOmitted` instead of stringifying or dropping them, and the timeline renders thumbnails that open in the shared media viewer or the "Screenshot not retained" placeholder; verify with normalization unit tests for each agent and an e2e test of the thumbnail and placeholder
- [x] 6.6 Document the registry and how to add a group in `ARCHITECTURE.md`, add `src/chat/uatu-tools/` and `src/preview/frame-bridge/` to the `CLAUDE.md` folder map, and note the shared seam for `add-chat-as-unit`; verify `module-structure` tests pass

## 7. Render tools

- [x] 7.1 Record the prompting Hub user per conversation from the Hub's signed policy principal (resolving subagent children to their parent), and stamp the Hub user on render claim/result requests through `src/session-contract/headers.ts`; verify with a session-contract test and a Hub proxy test that the header is set from the authenticated user and cannot be supplied by the browser
- [x] 7.2 Add the session render-request registry (settle once, claim, 4 in flight, 15 s claim and 30 s operation timeouts, abandonment), its SSE stream, and the claim/result routes; verify with unit tests for first-claim-wins, a late reply ignored after timeout, the cap, and lost-claimer errors
- [x] 7.3 Relay the stream as the workspace-scoped `render` live topic in the Hub broker, delivered only to the recorded user's streams, with claims and results forwarded only from that user; verify with broker tests for user filtering and that pages showing other conversations still receive requests
- [x] 7.4 Update `api/streaming.yaml`, `api/openapi.yaml`, the revisions and `api/CHANGELOG.md` for the topic, the `render.page` event and the routes; verify the api contract tests pass
- [x] 7.5 Add the browser performer: subscribe every visible page to `render`, claim requests, keep a hidden inert render frame at the requested viewport with the user's per-file switches, and serve `/__uatu/render` wrappers for Markdown, AsciiDoc and SVG; verify by e2e that rendering leaves the user's preview, scroll, selection and focus unchanged and works while another conversation is shown
- [x] 7.6 Implement the bridge render operations: screenshot (viewport, full page, element; scaling and the byte cap), snapshot with references and line ranges, click, fill, press, scroll, and contained navigation; verify with bridge unit tests and e2e against a fixture page
- [x] 7.7 Implement the `uatu-render` group (`render_open`, `render_screenshot`, `render_snapshot`, `render_click`, `render_fill`, `render_press`, `render_scroll`) with path policy checks, reporting of the per-file switches, and image results; verify with unit tests per tool and an e2e test where a scripted agent call returns a PNG of a fixture page
- [x] 7.8 Add the viewing indicator (`render.page` on the conversation stream, the composer chip) and Watch (view-only floating panel on desktop, full-screen sheet on touch, only in the performing tab); verify by e2e at desktop and touch sizes that the chip names the file, clicks in Watch do not reach the page, and the chip clears when the page is lost
- [x] 7.9 Verify the no-tab, two-tab, other-user and tab-closed paths by e2e: a timely "open Uatu" error, exactly one performer, no performance in another user's tab, and the "render page lost" error
- [x] 7.10 Document the render tools, their tab dependency, Watch and the DOM-capture limits in `docs/CHAT.md`; verify the documented tool names and parameters match the registry
- [x] 7.11 Show the viewing indicator beyond the composer: the preview header's "Agent is viewing this file" badge with Watch (same rule and control as the composer's) while the selected conversation's render page is the previewed file, and the touch Chat tab's viewing mark and accessible name, all derived from `chat/render-indicator.ts`; verify by e2e at desktop and touch sizes that the badge shows for the matching file only, follows navigation and conversation changes, its Watch opens the panel, and the badge and mark clear when the page is lost

## 8. Integration checks

- [x] 8.1 Run `bun run test:ci`, `bun run test:e2e` and `bun run build`, and verify they all pass
- [ ] 8.2 Exercise the flow in `bun run dev` with Claude Code and OpenCode 2.x: view an HTML fixture, send a review, ask the agent to screenshot and click through the page, and record the evidence with `UATU_E2E_SCREENSHOTS_DIR=openspec/changes/add-html-view-and-agent-render/screenshots`
- [x] 8.3 Run `openspec validate add-html-view-and-agent-render --strict` and verify it passes

## Workflow follow-up

- Coordinate with the `add-chat-as-unit` session so its `uatu-chat` group uses the shared registry.
- Archive the change after review.
