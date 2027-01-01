# src/chat/

The agent chat surface — shared seam + machinery at the root; agent-specific stacks below the seam.

## Rules across modules

- Each native session belongs to one agent for life. The public conversation keeps its original ID across switches; use the summary's `agent` and `switchRevision`, not the ID prefix, for the current destination. Only the router resolves a public ID to the active native session.
- Choose sources by `agent-switch` and require `uatu-tools` on destinations. The installed projection, not a pending snapshot or picker selection, supplies the client's write revision.
- Agent-specific code lives below the seam, in `opencode/`, `claude/` and `antigravity/`, each with a `descriptor.ts` (the agent's id, name and declared login, which `cli.ts` registers; the Hub's Agent accounts read those whose login the Hub manages).
- Each agent's `sdk-coverage.ts` holds the hand-kept annotations for the SDK coverage report (`bun run coverage:agents`, `scripts/agent-coverage.ts` → the dashboard issue #480, published by the `agent-coverage` workflow).
- Keyboard submission steers by default, with Alt/Option+Enter queuing while a steering conversation is busy — the dock is one list, steers in OpenCode's inbox first, then the Uatu-held queue; an immediate-steering agent gets the same keys, but its steer goes to the running turn at once and never enters the dock.

## Modules

- `adapter.ts` — the adapter coordinator: the provider handle, the event pump's one dispatch order, the admission lane, receipts, live turns, configurations and the activity signal, over its modules in [`adapter/`](./adapter/README.md).
- `agent-switch.ts` — the header picker's staged destination and reasons the current conversation cannot switch yet.
- `agents.ts` — the multi-agent registry + router: qualified conversation ids, per-agent status, merged inventory.
- `ansi.ts` — renders tool output as terminal text against the terminal's palette.
- `antigravity/` — the Antigravity stack; see [its README](./antigravity/README.md).
- `attachment-view.ts` — the one contract for the attributes that let an attachment open in the media viewer.
- `capability-control.ts` — takes a control off the page while the agent lacks its capability and puts it back in place.
- `chat-context.ts` — what a feature module may read from `initChat`: the projection, the capabilities and the models. A new feature takes the members it needs and adds its own.
- `claude/` — the Claude Code stack; see [its README](./claude/README.md).
- `client.ts` — client transport.
- `composer.ts` — the browser Composer workflow.
- `context-meter.ts` — the context-occupancy meter and its readout.
- `conversation-totals.ts` — folds priced usage carriers and task rows into the cost receipt.
- `draft-insert.ts` — Attaches Preview quotes to a selected or new conversation's draft.
- `handoff-context.ts` — filters and budgets attributed history for the automatic handoff and MCP lookup.
- `history-position.ts` — names where an older-history page continues, valid while the conversation only grows.
- `loaded-range.ts` — re-reads a conversation's loaded history as one consistent snapshot while it streams.
- `login-action.ts` — says where a missing login is fixed: the Hub's Settings, or the agent's own command outside a Hub.
- `login-guidance.ts` — the "not logged in" notice and the status polling behind it.
- `managed-process.ts` — stops a runtime's child process group (SIGTERM, grace, SIGKILL) and keeps a bounded copy of its output.
- `media-viewer.ts` — opens attachments and visuals in `zoom/`'s shared viewer behind the blob:/same-origin source guard.
- `opencode/` — the OpenCode stack; see [its README](./opencode/README.md).
- `outstanding-requests-pill.ts` — counts the permissions and questions waiting for an answer and leads to the first.
- `path-agent-runtime.ts` — the runtime for an agent found on PATH, discovery plus one version probe that answers at its 10 s deadline and reaps its process group in the background, which Claude Code and Antigravity configure.
- `pending-interactions.ts` — holds the permission and question requests an agent waits on through callbacks (settle once, cancellation, abandonment, reconnect lists).
- `plan-usage-readout.ts` — the plan-usage chip, its rate limits and the cost receipt.
- `prompt-rail.ts` — the rail of the reader's prompts beside the timeline.
- `provider.ts` — the seam (with `types.ts`).
- `push-queue.ts` — the async queue behind a provider's `events()`.
- `quote-chip.ts` — Renders draft, sent and queued quotes as chips and opens them read-only.
- `receipt-view.ts` — itemizes the cost receipt by agent, type, or model.
- `receipts.ts` — holds idempotency receipts: a request repeated under the same key joins the first run instead of running again.
- `registered-agents.ts` — lists the offered agents in picker order, which `cli.ts` registers.
- `render-indicator.ts` — Tracks the selected conversation’s render page for the composer, touch tab and preview badge.
- `replay.ts` — the event replay ring and its bounded subscriptions, which resume a client from its cursor.
- `scheduled-wakeups-pane.ts` — the pending and paused wakeups above the composer, with cancel and release.
- `service.ts` — the lazy service.
- `surface-visibility.ts` — says whether the chat is the surface in front, which the hub switcher's viewed acknowledgement also reads; it imports nothing, so reading it does not load the chat panel.
- `surface.ts` — the desktop chat panel: open state, split fraction, divider drag and what is stored.
- `switch-blockers.ts` — row-level reasons a CLI cannot switch yet, shared by the picker and workspace.
- `tab-label.ts` — Composes the accessible name of the touch Chat tab.
- `task-inspection.ts` — drives the running-task drill-down: an agent task's live child transcript, a shell task's output tail, and the re-read from disk that follows a run which streams nothing.
- `thread-history.ts` — composes native visits into a single timeline and enforces the latest Undo boundary.
- `thread-id.ts` — scopes native row and call identifiers to the visit that produced them; identifies switch markers and missing history.
- `thread-store.ts` — retains workspace-local session links, reservations and delivery evidence.
- `thread-workers.ts` — preserves worker dismissal identities on return visits.
- `threads.ts` — coordinates handoff admission, recovery and inventory.
- `timeline-renderer.ts` — the timeline renderer.
- `tool-images.ts` — Keeps tool result images as thumbnails or reports that a screenshot was not retained.
- `turn-liveness.ts` — holds the agent-neutral facts each normalizer writes so image capture knows when a reply's text is final and its turn has ended.
- `types.ts` — the seam types (with `provider.ts`).
- `uatu-tools/display-name.ts` — Maps registered tool names from both agents to readable labels.
- `uatu-tools/registry.ts` — Agent-neutral tool groups, schema checks and conversation attribution. See [Uatu agent tools](../../docs/architecture/chat-agents.md#uatu-agent-tools).
- `uatu-tools/render-requests.ts` — Tracks the prompting user, claims, page holders, request limits and timeouts.
- `uatu-tools/render-tools.ts` — The `uatu-render` group: open a page, inspect it, interact with it and capture screenshots.
- `uatu-tools/thread-tools.ts` — read-only `thread_read` lookup for the current conversation, with bounded text slices and opaque cursors.
- `ui.ts` — `initChat`, which coordinates the feature modules, and the Composer's DOM presentation.
- `validation.ts` — client validation.
