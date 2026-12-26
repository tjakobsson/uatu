# Split the chat adapter into a coordinator and cohesive modules

## Why

`src/chat/adapter.ts` is 8,329 lines and the most frequently changed file in the repository (40 commits since it was created in August 2026). The `ChatAdapter` class alone spans lines 788–7213 and holds at least six unrelated state clusters that reach into each other's private fields. Recent fixes landed in three different clusters of the same class: #572 in worker activity, #596 in permission approvals and #611 in history reads. Each fix needed a reader who understood the whole file. The coupling shows in the code:

- The "revert in flight" test `reversibleMutations.has(id) || revertReconciliations.has(id)` is repeated by hand at six sites, plus a variant in `deliveryPaused`.
- `readHistoryWithQuestions` (lines 1278–2448) is a single 1,171-line method. It mixes reversible history, worker attribution, background tasks and their outcome vetoes, questions and permissions, and the Dock, then commits their shared staging together at about lines 2386–2407.
- The tests reach past the interface. `projectionForTests` is called 512 times across about 240 tests in `adapter.test.ts`, and also in the v2 provider tests (×27), `ui.test.ts` (×7), the v2 worker-outcome-race tests (×3), the v2 worker-final-handoff tests (×2), the v1 provider tests (×2), the Antigravity provider tests (×1), `service.test.ts` (×1) and `tests/e2e/server.ts` (×2). `pendingSteersForTests` is called 26 times, `retainedSettlementsForTests` is another hook, and there are 49 casts to private members. Because the tests pin private shape, moving code means rewriting tests, and that cost discourages the split.

## What Changes

- `src/chat/adapter.ts` becomes the coordinator. It keeps `ChatAdapter` and its public methods, so existing imports keep working. It also keeps the genuinely cross-cutting state: the provider handle, projections and their eviction, the per-conversation admission lane, receipts, live and stopping turns, configurations, the activity signal and the optional task scheduler.
- New modules under `src/chat/adapter/` each get a colocated `*.test.ts`:
  - `errors.ts`: the 23 exported error classes, moved from lines 472–651.
  - `conversation-projection.ts`: `ConversationProjection`, plus the helpers it shares with the coordinator (the agent-neutral turn-token helpers, `mergeInteraction`, `sameConversationItems`, `workerRecoveryAliases` and the worker outcome-veto helpers).
  - `reversible-history.ts`: reversible history state, mutations and revert reconciliation. It exposes the "revert in flight" predicate exactly once.
  - `interactions.ts`: the permission and question registry, mirroring to parents, announcements and notification observation.
  - `background-recovery.ts`: background work, recoveries, readiness and generation state, stop/release/cancel/taskOutput, the worker outcome-veto staging, and the background-task and scheduled-wakeup readers that history reads use.
  - `worker-accounting.ts`: child usage, models, prompts and transcripts, launcher accounting, and attribution epochs and reconstruction. It also owns the session-parent tree.
  - `dock.ts`: the whole Dock. That covers held, dormant and steered messages, the steer lifecycle, publishing of queued and paused messages, tracking of turn settlements, and immediate steering with its refusal notices.
  - `history-reader.ts`: paging, coverage, the revert boundary and the cursor. Each module contributes a staging step, and the reader commits all stages together. A few steps that the current method runs before its commit keep running there, unchanged (design D9).
- The event pump stays in the coordinator. It is rewritten to dispatch each event to the modules in one explicit order.
- `ChatAdapter` accepts an optional projection store. Production uses the default store; tests use it for fault injection. The test hooks `projectionForTests`, `pendingSteersForTests` and `retainedSettlementsForTests` are removed, along with the private-member casts. Tests for extracted behaviour move into each module's colocated test.
- The shared `FakeProvider` test harness moves from `adapter.test.ts` to `tests/chat/fake-provider.ts`.
- CLAUDE.md, ARCHITECTURE.md and `tests/unit-timings.json` are updated to match.
- Behaviour, wire types and the published API contract do not change. Small bug fixes found during extraction are allowed. Each lands in its own commit, with a failing test first. Any fix that needs a contract change is deferred to a separate PR.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `module-structure`: adds a requirement that pins the chat adapter's decomposition. The adapter is a coordinator plus single-responsibility modules under `src/chat/adapter/`, its unit tests are colocated, it has no test-only reach-through hooks, and fault injection goes through a declared projection store.

## Impact

- `src/chat/adapter.ts`: shrinks to the coordinator. `ConversationProjection`, the error classes, and the attribution, Claude-turn and cursor helpers leave the file.
- New files: eight modules and their tests under `src/chat/adapter/`, plus `tests/chat/fake-provider.ts`.
- Importers of moved symbols are updated directly, with no re-export barrel. Today's importers of `src/chat/adapter.ts` are `src/chat/service.ts`, `src/chat/agents.ts`, `src/chat/registered-agents.ts` (type only) and `src/server/routes.ts`, plus tests under `src/chat/`, `src/server/` and `tests/` (including `tests/e2e/server.ts`, `tests/e2e/chat-service.ts` and `tests/notification-pipeline.ts`).
- `src/chat/adapter.test.ts`: tests move into the module tests. The remaining coordinator tests drive status through provider events. The v1, v2 and Antigravity provider tests, the v2 worker tests, `ui.test.ts`, `service.test.ts` and `tests/e2e/server.ts` switch from `projectionForTests` to the projection store. `src/chat/adapter-withheld-marker.test.ts` and `src/chat/adapter-counter-retry.test.ts` (#625) fold into the module tests.
- No change to `api/contract.json`, `api/openapi.yaml`, `WORKSPACE_API_REVISION` or any wire type.
- Docs: the chat folder map in CLAUDE.md. In ARCHITECTURE.md, the adapter line in the folder tour (:291–292), the `ConversationProjection.recover()` paragraph (:631), the turn-token paragraph (:988) and the `heldQueues` reference (:1144). The archived note in `2026-11-08-fix-worker-recovery-stream-overflow/design.md:36` that "`ConversationProjection` remains in `src/chat/adapter.ts`" is superseded by this change.
- Delivery: one PR titled `refactor(chat): …`, built as one commit per module.
