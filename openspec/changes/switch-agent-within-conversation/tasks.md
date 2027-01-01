# Tasks

## 1. Prove the Antigravity MCP path

- [x] 1.1 Exercise the installed `agy` ACP transport with an isolated, synthetic read-only tool after obtaining any required live-test approval. Record version, discovery, actual calls on new and resumed sessions and teardown in the change evidence. Treat missing proof as a release blocker, not a successful fallback.
- [x] 1.2 Connect the history group to Antigravity's `session/new` and `session/load` through a per-process transport. Test simultaneous sessions, unknown identity before binding, failed load, cancellation, timeout, idle reaping and shutdown with ACP fixtures; verify no change to unrelated permissions or local CLI configuration.
- [x] 1.3 Document transport lifecycle and capability reporting in the Antigravity README and `docs/architecture/chat-agents.md`. Verify a missing connection reports unavailable lookup without breaking ordinary chat, and legacy 1.x tests still pass.

## 2. Link native sessions without copying transcripts

- [x] 2.1 Add the private workspace binding store, segment boundaries, revision checks and pending-operation records. Test isolated workspaces, restart, duplicate membership, concurrent updates, failed writes and absence of transcript bodies.
- [x] 2.2 Resolve public conversation IDs above the native router and collapse linked inventory entries while preserving the original title and explicit renames. Test existing IDs, equal bare IDs, missing agents, late inventory replies, notifications, aliases and restored selection.
- [x] 2.3 Define active agent, binding revision, switch request, blocking reasons, provenance and failures in the client, validators, OpenAPI and stream contracts. Update revision metadata, examples and migration fragment; verify schema validation, stale-consumer refusal and revision tests.
- [x] 2.4 Update the fixed-owner statements in `CLAUDE.md`, `src/chat/README.md` and architecture guidance. Check examples against tests for native ownership and the stable public ID.

## 3. Read one ordered timeline

- [x] 3.1 Implement bounded native segment seeks, collision-safe item references and composite paging. Verify A → B → A order, pagination across switches, unavailable ranges, edits, rewrites, concurrent appends and large-transcript work bounds.
- [x] 3.2 Fence live replay by binding and generation, resync through the existing Hub channel and preserve native identities for interactions, notifications, worker evidence, personal dismissals and render pages. Test early destination events, late source events, reconnects and two open clients.
- [x] 3.3 Enforce the latest segment boundary for all reversible actions before interruption or file changes. Test direct and implicit cross-boundary requests, same-CLI return, replacement after reverting the first switched turn, and untouched older files. Document the boundary in Chat guidance.

## 4. Deliver automatic context and MCP history

- [x] 4.1 Build the shared eligible-history reader and context budget. Test first visit, resume delta, fresh-session recovery, attached quotes and notes, partial replies, selected outcomes, Unicode, truncation references, tight context windows and excluded content.
- [x] 4.2 Deliver attributed context separately from user text across the three providers. Test the exact native request and live, replayed, copied and restored prompts, including lookalike text, attachments, slash commands, omission of nested handoffs and a never-truncated new request.
- [x] 4.3 Register `uatu-thread` and `thread_read` with guidance and display names. Test paged and sliced reads, foreign and stale references, revoked or provisional access, changed history, parallel callers and tool invocation during admission. Document the input bounds and exclusions alongside the registry.
- [x] 4.4 Verify all three provider integrations call the same filtered reader on new and resumed sessions. Check the actual returned context, connection loss, truthful diagnostics and unchanged permission decisions with transport tests.

## 5. Commit a switch with the prompt

- [x] 5.1 Extend the existing prompt route and admission lane with the staged target and revision. Test authenticated Hub and workspace requests, origin and ownership checks, missing preconditions, stale tabs, competing sends, caller-scoped retries and rejection of direct member mutations.
- [x] 5.2 Check source and returning target idleness at dispatch. Test each blocker, including live or unknown work, Dock entries, interactions, wakeups and staged history; assert no automatic cancellation, queue transfer or send after unblocking.
- [x] 5.3 Commit the binding and delivered range on acceptance only. Exercise failure injection around creation, first tool call, dispatch, lost response and restart; verify no duplicate prompt, premature history access, ghost entry or silent fallback. Document recovery of uncertain delivery.

## 6. Switch in the existing Chat surface

- [x] 6.1 Reuse the header agent name and picker for local staging. Test keyboard, pointer, touch, dismissal, narrow layouts, focus, status and login errors, explicit destination and sharing notice, attachment incompatibility and draft preservation. Keep New conversation separate.
- [x] 6.2 Follow the destination's model, mode, effort and commands without leaking staged selections or late catalog responses. Test cancellation, accepted switches, a remote switch under a private draft and return to a previous configuration.
- [x] 6.3 Render switch boundaries and restrict reversible controls to the latest segment. Verify one ordered timeline, prompt rail, scroll position, original prompt text, per-agent usage counted once, active context meter and older read-only turns. Update user-facing Chat instructions with the verified flow.
- [x] 6.4 Add desktop and touch Playwright journeys through OpenCode 2.x → Claude Code → Antigravity → OpenCode 2.x. Assert one chooser row, stable ID/title, correct receiver and context on each send, restoration on reload and another client, and actionable busy and failure states.

## 7. Integration acceptance

- [x] 7.1 Run a separately authorized real-CLI round trip with synthetic history and an omitted fact fetched through `thread_read` by each CLI. Record versions, actual calls and results, resume behavior and cross-conversation refusal. Do not mark complete on mock-only evidence.
- [x] 7.2 Run `bun run typecheck`, relevant Bun chat, Hub and API tests, `bun run api:validate`, focused desktop and touch E2E and `openspec validate switch-agent-within-conversation --strict`. Record results, unexecuted checks and any remaining blockers.
- [ ] 7.3 Check the `uatu-agent-tools` baseline against `add-html-view-and-agent-render` before integration. Once that spec exists, reconcile its Antigravity exclusion for the history group only; verify strict validation and no conflicting archived requirement.
