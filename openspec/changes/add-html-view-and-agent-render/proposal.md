# Proposal

## Why

Agents in Uatu write HTML pages, SVG diagrams and documentation, but Uatu
shows HTML only as source, and agents cannot see what they produced. Giving
feedback means retyping what you see into the chat. This change lets you view
rendered HTML safely, point at parts of any rendered preview and send them to
the agent, and lets the agent look at and navigate the rendered result itself.

## What Changes

- **Rendered HTML view.** Workspace `.html`/`.htm` files gain a Rendered view
  beside Source and Diff. The page runs in a sandbox with its own empty origin,
  so its scripts cannot act as you in Uatu. "Open in new tab" opens the same
  sandboxed page.
- **Workspace resources by default.** The default policy restricts resource
  requests covered by CSP to workspace files. It does not block WebRTC;
  disable scripts for untrusted HTML. A per-file "Allow external resources" switch lets
  CDN-hosted fonts, scripts and styles load. Neither Preview nor the agent's
  render frame can navigate to another origin, even with that switch on.
  Agent-rendered Markdown, AsciiDoc and SVG load workspace resources only.
  Pages can never read Uatu's API.
- **Per-file "Disable scripts" switch.** Page scripts run by default; the
  switch blocks them while Uatu's own bridge keeps marking and agent rendering
  working.
- **Short-lived page links.** Each view gets its own link token, bound to one
  watched root and expiring after an hour without use.
- **Source line tracing.** Rendered HTML, Markdown and AsciiDoc elements carry
  the source line range they came from.
- **Marking for the agent.** In any rendered preview you can:
  - select text and choose "Add to chat";
  - pick an element, as with a browser's Inspect tool;
  - collect several pinned comments in review mode and send them as one
    message.

  Each quote names the file, line range, element path and quoted text, and
  lands in the composer as editable text. With no conversation open, the agent
  menu opens and a new conversation receives the quote. Pending review
  comments are kept on the Hub per user and workspace, so they follow you
  between devices, and unsent comments expire after 30 days.
- **Uatu agent tools.** A per-conversation Uatu tool server that agents call
  through MCP. Uatu tool groups register with it once, and it reaches each
  agent the way that agent supports. This change ships one group; the
  `uatu-chat` notes/tasks tools planned in `add-chat-as-unit` are meant to be
  the next group.
- **Render tools for agents.** Agents can open a workspace page (HTML, SVG,
  Markdown, AsciiDoc) at a desktop or phone viewport, take screenshots, read a
  text outline of the page, and click, type, press keys and scroll. The work
  runs in one of your visible Uatu tabs of that workspace, in a hidden frame
  that does not disturb what you are looking at. A composer chip shows what the
  agent is viewing, with a view-only Watch panel. Screenshots appear as
  thumbnails in the tool-call row. With no suitable tab open, the tool says so.
- **BREAKING (workspace payload):** the document kind gains `html`, the Hub
  live stream gains a workspace-scoped `render` topic, and tool results can
  carry images. API revisions and the
  changelog follow the repository's contract rules.

## Capabilities

### New Capabilities

- `html-preview`: sandboxed rendering of workspace HTML, its capability-token
  route, the external-resources switch, and open-in-new-tab.
- `preview-feedback`: source line tracing in rendered previews, the shared
  quote format, text selection, element picking, and review mode with its Hub
  comment store, feeding the chat composer.
- `uatu-agent-tools`: the per-conversation Uatu tool server, tool groups, how
  each agent receives them, and which agents have them.
- `agent-render-tools`: the render tools, how a browser tab carries them out
  for the agent, the viewing indicator, and screenshot thumbnails in chat.

### Modified Capabilities

- `document-source-view`: the view chooser offers Rendered, Source and Diff
  for HTML documents.

## Impact

- **Server:** a new token-scoped HTML route in `src/server/routes.ts`, built
  on the static-file policy; document classification and render dispatch gain
  an `html` kind; render-request settlement modelled on pending interactions.
- **Hub:** the session path classifier (`src/session-contract/paths.ts`)
  forwards the token route without Hub cookies, because a sandboxed page
  cannot send them; a new `render` live topic; a capped review-comment store
  per user and workspace; the prompting Hub user is passed to the session so
  render work stays in that user's tabs.
- **Render pipeline:** Markdown (micromark events) and AsciiDoc (`sourcemap`)
  emit source-line attributes, which the sanitizers allow.
- **Preview client:** iframe mounting, view chooser, a bridge script inside
  the frame, selection and picker UI, the review panel, and the Find fallback.
- **Chat:** composer draft insertion and creation from a quote; tool-result
  images in Claude Code and OpenCode normalization and the timeline; Claude
  Code provider (`mcpServers`, `allowedTools`); OpenCode 2.x provider
  (`connectClientMcp`). OpenCode 1.x
  and Antigravity do not get the tools in this change.
- **API contract:** `api/openapi.yaml`, `api/streaming.yaml`,
  `api/CHANGELOG.md`, and the revision constants.
- **Dependencies:** `html-to-image` (MIT, approved) for in-browser
  screenshots. Everything
  else uses existing dependencies (`hast-util-from-html` for HTML positions,
  `@anthropic-ai/claude-agent-sdk` and `@opencode/client` for MCP).
- **Coordination:** `add-chat-as-unit` (feat/chat-as-unit) should build its
  `uatu-chat` tools on the shared tool server instead of its own wiring.
