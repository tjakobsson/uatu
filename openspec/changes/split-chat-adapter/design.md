# Design — split-chat-adapter

## Context

See proposal.md (Why) for the motivation. This section covers only the current shape of the code that constrains the split.

`src/chat/adapter.ts` (8,329 lines at merge `a01438f7`) declares, in order:

- Private helpers and read guards (lines 1–471). Since #625 these include the worker outcome-veto helpers (about 151–375), which the projection, background recovery and the history read all use.
- 23 exported error classes (472–651).
- Dock, revert and option types and constants (652–787).
- `ChatAdapter` (788–7213).
- Title and selection helpers.
- `ConversationProjection` (from 7282).
- The attribution, launcher, turn-token and history-cursor helpers (through 8329). #646 made the turn-token helpers agent-neutral (`snapshotTurn`, `orderedTurn`, `preserveClosedTurn`, `sealOpenTurns`, `turnEvidenceChanged`, over the tokens in `src/chat/turn-liveness.ts`).

`ChatAdapter`'s private fields fall into recognisable clusters, but nothing enforces the boundaries between them:

- **Interactions**: `publishedQuestions`, `questionReads`, `announced`, `pendingInteractions` and others.
- **Background recovery**: `backgroundWork`, `backgroundRecoveries` and others.
- **Reversible history**: `reversibleHistory`, `reversibleMutations`, `revertReconciliations`.
- **The Dock**: `heldQueues`, `dormantQueues`, `pendingSteers`, `steerSettlements`, `deliveredSteers`, `admittingSteers`, `inboxReads`, `publishedPaused`, `settledTurns`, and, since #647, the immediate-steering state `immediateSteers` and `steerRefusals`.
- **Worker accounting**: `childUsage`, `childModels`, `childPrompts`, `childTranscripts`, launcher maps, the attribution epoch, arrival and reconstruction maps, and `sessionParents`.

Two places couple all of the clusters at once:

- The event pump fans each provider update out to every cluster.
- `readHistoryWithQuestions` (1278–2448) stages contributions from every cluster, then commits them together.

That second commit is subject to the bounded-commit contract of the archived `2026-11-08-fix-worker-recovery-stream-overflow` design. Callers never observe a half-committed projection, and no `await` sits between final validation and commit.

The Dock follows the archived `2026-10-31-opencode-v2-steering` design. Steers live in OpenCode's inbox and queued messages are held by Uatu. Both halves form one Dock, as `GLOSSARY.md` defines it, and that design's decisions are behaviour the split must keep.

## Goals / Non-Goals

**Goals:**
- Each state cluster lives behind one module interface. Other modules cannot read its fields.
- History reads keep their all-or-nothing commit. The way modules contribute to that commit becomes visible in the code.
- Tests exercise behaviour through interfaces, so later changes to a module's internals do not rewrite tests.

**Non-Goals:**
- No change to the provider seam (`src/chat/provider.ts`), to wire types or to the published API contract.
- No renames of public `ChatAdapter` methods or exported error classes beyond the import path the move forces.
- No decomposition of `src/chat/service.ts`, `src/chat/agents.ts` or the per-agent providers.
- No new behaviour. The only behaviour changes allowed are the separately committed small fixes under D1.

## Decisions

### D1. Internal refactor; small fixes allowed, contract changes deferred

The public methods of `ChatAdapter` that `service.ts`, `agents.ts` and the server routes call keep their behaviour. A bug found during extraction may be fixed in this PR, provided that:

- it lands in its own commit;
- that commit starts with a failing test; and
- the fix needs no wire-type or published-contract change.

So there is no change to `api/contract.json` or `api/openapi.yaml`, and no `WORKSPACE_API_REVISION` bump. A fix that would need a contract change is recorded and deferred to a separate PR.

*Rationale:* extraction is when latent bugs become visible. Forbidding fixes would mean carrying a known bug through a rewrite of the code that contains it. Isolating each fix keeps the move commits reviewable as moves.

*Alternatives rejected:*
- **Move-only, no fixes.** This preserves known defects deliberately and forces a second pass over freshly moved code.
- **Fixes folded into the move commits.** This hides behaviour changes inside large diffs that reviewers read as relocations.

### D2. One PR, one module per commit, in dependency order

The work ships as a single PR. Each commit extracts one module, and each commit passes typecheck and `bun run test:ci`. The order is:

1. errors
2. conversation projection
3. reversible history
4. interactions
5. background recovery
6. worker accounting
7. Dock
8. history reader

After the history reader come the pump rewrite, hook removal and docs, as needed.

The order follows the dependencies:

- **Errors and the projection** are leaves. Every later module uses them.
- **Reversible history** comes next because interactions, the Dock and the history reader all query its revert-in-flight predicate.
- **The Dock** comes late because it needs that predicate and the turn-status reports.
- **The history reader** comes last because it consumes a staging step from every other module.

When a module needs something whose owner has not been extracted yet, it receives it from the coordinator through its context. For example, interactions need parent lookups before worker accounting exists. The context is rewired when the owner is extracted.

*Alternatives rejected:*
- **One PR per module.** Eight PRs against the most-churned file would each leave a hybrid adapter, and each would pay rebase costs against concurrent fixes. The test hooks also cannot be removed until every module exists.
- **One squashed commit.** An 8,000-line move with test rewrites cannot be reviewed.

### D3. Layout: coordinator at `src/chat/adapter.ts`, modules under `src/chat/adapter/`

`ChatAdapter` stays in `src/chat/adapter.ts`, so existing imports of it keep working. The new modules are `errors.ts`, `conversation-projection.ts`, `reversible-history.ts`, `interactions.ts`, `background-recovery.ts`, `worker-accounting.ts`, `dock.ts` and `history-reader.ts`. Each has a colocated `*.test.ts`.

`conversation-projection.ts` also holds the helpers that the projection shares with the coordinator: the turn-token helpers (`turnOf`, `withTurn`, `snapshotTurn(s)`, `orderedTurn`, `preserveClosedTurn`, `sealOpenTurns`, `turnEvidenceChanged`), `mergeInteraction`, `sameConversationItems`, `workerRecoveryAliases`, and the worker outcome-veto helpers (`workerOutcomeVeto`, `withWorkerOutcomeVeto`, `transferWorkerOutcomeVeto`, `replacesHistoryOnlyOutcome` and their private support, about 225 lines). The turn-token helpers stay with the projection rather than moving to `src/chat/turn-liveness.ts`, because ARCHITECTURE.md makes the projection the only place that freezes, copies, seals, preserves or compares tokens.

Importers of moved symbols are updated to import from the new module directly.

*Alternatives rejected:*
- **Sibling files such as `src/chat/adapter-dock.ts`.** These would crowd a `src/chat/` folder that already holds about a hundred files, and they would hide the fact that the modules belong to one coordinator.
- **`projection.ts`.** This name collides with the browser reducer at `src/chat/projection.ts`.
- **A re-export barrel from `adapter.ts`.** That gives one symbol two import paths and hides the move from search.

### D4. The Dock module owns the whole Dock

`dock.ts` owns all Dock state:

- held and dormant messages;
- pending steers;
- steer settlements, delivered steers, admitting steers and inbox reads;
- tracking of published paused messages;
- its clocks and timeouts.

It also owns the steer lifecycle: admit, withdraw, inbox deltas, reconcile, held delivery and publishing of queued messages. Turn-settlement tracking (`settledTurns`) is part of the Dock too.

It also owns immediate steering (`add-antigravity-chat` D9, #647): `dispatchImmediateSteer`, `settleImmediateSteer` and `recordImmediateSteer`, the in-flight count `immediateSteers`, and the `steerRefusals` notices (at most 20 per conversation). An immediate steer is never a Dock entry, but it shares the steer admission bound and the steer errors, and it is decided in the same admission table (opencode-v2-steering D6, at about `adapter.ts` 2658–2670). The Dock exposes "an immediate steer is in flight" to the coordinator, whose `cancel` uses it to bypass the admission lane, and contributes the refusal notices to the latest history page through its staging step (D9). This placement was confirmed during re-validation (see Open Questions).

The coordinator supplies the Dock with:

- the per-conversation admission lane;
- dispatch;
- projection access;
- configuration;
- the revert-in-flight predicate from reversible history.

The coordinator also reports status changes, dispatch, abort and conversation removal to the Dock. Removal (today's `forgetActivity`, when a conversation leaves the workspace or is deleted) clears that conversation's admission fences, settlement markers and immediate-steer refusal notices (the notices already published into its projection are removed there, so subscribers and replay drop them too, task 8.11; a history read adds the Dock's notices to its latest page only after its last await, so a removal during the read is not undone by its commit, task 8.12), and retires its unsettled immediate steers so that an answer the agent gives afterwards settles nothing (task 8.9); its held and pending messages are left as they were before the split; projection eviction is a different event and clears none of them (see D16 below). Antigravity sends no deletion event, so its provider reports a session its listing no longer holds as deleted, once; without that report a deleted Antigravity conversation never reached removal (a D1 fix in its own commit, task 8.7). Reporting it also retires what the provider kept for the conversation: its process, turn, permissions and history, so a returning id loads afresh (task 8.13). Retirement detaches the conversation from the provider before releasing anything, so a returning id gets a fresh one and work still in flight touches only the detached one, which publishes nothing (task 8.22): a load the retirement overtakes, during its own listing too, closes its process and installs nothing, its answer's settings included (tasks 8.16, 8.20, 8.24), a prompt it overtakes fails as not found before anything is recorded (tasks 8.17, 8.26), a history read it overtakes, transcript-only reads included, serves nothing (task 8.25), and the ended turn publishes no usage after it (task 8.21). The deletion is therefore the only event the pump gets for a retired conversation, and no lookup of the gone id holds the pump behind a listing (task 8.23). Removal by deletion fails a projection whose turn is still live, since the agent publishes no end for a deleted conversation (and the pump would reject one); a failure leaves the held messages held (task 8.15), and it does not re-derive the background work removal forgot (task 8.19). Its listings run one at a time, so a reading agy gave earlier is never applied after a later one (task 8.8). The login recheck before a prompt waits for a listing that starts after it asks; the chooser and lookups share the listing running, so they wait for one listing at most (task 8.14). A load checks the id against a listing of its own that is applied to nothing, so it waits for no other listing and cannot undo what an applied one found (task 8.18). The slot stays taken through the handoff to the queued listing, so a caller arriving then shares it (task 8.10).

The cut must preserve these decisions from the archived opencode-v2-steering design. Each one shapes the interface:

- **D1**: steers live in OpenCode's inbox, and queued messages stay Uatu-held for every agent. The Dock is agent-neutral and keys on capabilities (`steering`, `immediate-steering`), never on agent ids, so it holds messages the same way for 1.x, 2.x, Claude and Antigravity.
- **D3**: pending steers are tracked from inbox deltas and reconciled by `inbox.list`. A paused steer or held message is derived from settlement and from `deliveryPaused`. The Dock owns that derivation and asks reversible history for its part.
- **D6** (admission decision table) and **D7** (withdrawal): both run inside the coordinator's admission lane. The Dock receives the lane and never creates one of its own, so admission stays serialised with the coordinator's other per-conversation work.
- **D11**: the bound counts pending steers plus held messages. Both halves are Dock state, so the bound is checked in one place.
- **D14**: discarding an unknown admission removes only local ownership and invalidates deferred drains. The Dock keeps the receipts it needs through the coordinator's receipts, which the context passes in.
- **D16**: a delivered held message is removed by identity from the current queue. Settlement markers survive projection eviction within the bounded retention. Evicting a conversation's projection therefore does not clear its settlement markers; only conversation removal does. The Dock applies the retention bound itself.

The Dock stays inside the adapter's ownership; it is not a separate service.

*Alternatives rejected:*
- **Held-queue-only cut.** Steer code mutates the held queues in about nine places, such as switch-to-queue insertion, discard and reconcile. The queue cannot be owned apart from the steer lifecycle.
- **State-only cut** (a store of maps with the logic left in the coordinator). This is shallow and chatty, and it would leave fence and waiter lifetimes driven from outside the state they guard.

### D5. Reversible history owns its state and the revert-in-flight predicate

`reversible-history.ts` owns:

- the per-conversation reversible history state;
- in-flight mutations;
- revert reconciliation.

It exposes "is a revert in flight for this conversation" once. Today that conjunction is written out at six sites (5320–5321, 5943, 6428, 6480, 6537), plus inside `deliveryPaused` (3928, conjunction at 3931–3932). After this change every caller asks the module.

*Alternative rejected:* **a coordinator helper that reads the module's maps.** The predicate would be deduplicated, but the state would still leak.

### D6. Interactions own the permission and question registry

`interactions.ts` owns:

- the permission and question registry;
- creation timestamps and announcement ticks;
- mirroring of child interactions to their parents;
- announcements;
- observation of agent notifications.

This module is distinct from `src/chat/pending-interactions.ts` (#646), the provider-side holder for requests an agent hands over as callbacks (Claude Code's `canUseTool`). That holder stays where it is.

*Alternative rejected:* **separate permission and question modules.** The two share the registry, mirroring and announcement ticks. The history read also stages them together; #596 was a fault at exactly that junction.

### D7. Background recovery owns background work and its history contribution

`background-recovery.ts` owns:

- background work and unresolved work;
- recoveries, readiness and generation state;
- stop, release, cancel and `taskOutput`;
- the live background-task and scheduled-wakeup readers that history reads use;
- the worker outcome-veto staging added by #625 (withheld outcomes, history-only outcome replacement, veto transfer on supersession). The veto helpers themselves sit in `conversation-projection.ts` (D3), because the projection's `upsert`, `recover()` and interaction merge read them too.

### D8. Worker accounting owns child accounting and the session-parent tree

`worker-accounting.ts` owns:

- child usage, models, prompts and transcripts;
- launcher accounting;
- attribution epochs and reconstruction;
- the session-parent tree: `sessionParents`, `parentOf` and `isChildOf`.

Interactions and the pump query that tree through the module.

*Rationale:* the tree is filled and invalidated by the same child-session discovery that drives attribution. The other users only read it.

*Alternative rejected:* **keeping the tree in the coordinator.** That would add one more piece of shared mutable state to the coordinator. Its writes all come from accounting.

### D9. The history reader commits every module's stage together

`history-reader.ts` owns paging, coverage, the revert boundary and the cursor. It reads a page of the agent's **native history** (`GLOSSARY.md`) and turns it into Uatu's displayed conversation. Each module contributes a staging step: preparation against the old view, plus a commit. Preparation has no effect outside its stage, apart from the early effects listed below. The reader:

1. validates its fences;
2. commits the projection, using the existing `recover()`/`replace()`/`seed()` contract;
3. commits every module's stage synchronously, in one fixed order.

Some stages feed the projection commit rather than committing separately. Since #625, background recovery's outcome-veto stage supplies `projection.recover()` with its veto-only rows and covered launch witnesses, so that stage's output is an argument of step 2.

This preserves today's all-or-nothing commit of the staged state (about lines 2386–2407: allocation commits, the reversible-history commit, retired removals and question tracking) and the 2026-11-08 rule that no `await` sits between final validation and commit.

**Early effects.** The steps below take effect as they run, before the read's final validation. The pre-split adapter (`a01438f7`) ran each of them at the same point, and this change keeps them there:

1. The Dock's `reconcileInbox` (latest page only) replaces the pending steers from the agent's own inbox list.
2. Interactions' permission listing (`pendingPermissions`, inside its stage) publishes approval-order corrections to every projection that holds a listed request, which can change the approval offered first.
3. Worker accounting's steps before `stagePublication` bank and withdraw child tallies as they learn them. `inspected` banks the inspected child's spend and, while the pump runs, queues updates to the parent's launcher rows. `revokeContradicted` and `retireRevoked` withdraw contradicted child attribution. `attribute` reconstructs and banks child tallies not yet squared against the child's store. Since upstream #704, a covered read whose revert visibility changed, and whose page carries no timeline, reads the whole timeline after reading reversible history; `retireRevoked` at once withdraws the attribution of every child that timeline reports contradicted.
4. Without a covered revert boundary, the reader calls `reversibleHistory.read()`. It remembers the provider's state at once and, if that state clears a staged revert, schedules held delivery.
5. On a native read, just before the projection commit, the projection remembers the page's worker provenance: `rememberWorkerOrigins` records each worker row's native origins, and `rememberWorkerFallbacks` records each exact result-fallback relation and marks known ones stored. Later reads consult both, to tell an absent origin from a never-seen one and to match a fallback across storage clocks.
6. On a native read's recovery path, each row the read finds publicly equal to the projection's goes through worker accounting's `refreshEquivalent`. It carries the launcher's accounting binding onto the live row and, when the read holds newer descendant proof, replaces that row's private provenance in the projection (`refreshEquivalentTool`), without a replay frame.

Items 5 and 6 run after the last `await` but before `projection.recover()` or `projection.replace()` runs its admission check, so a refused admission leaves them behind too.

A read that then goes stale, fails or is refused leaves these effects behind, as the pre-split adapter did. Tests whose titles cite D9 pin this: `history-reader.test.ts` shows that a read gone stale has already run steps 1 to 4 (the whole-timeline withdrawal in a test of its own), and that a read refused at its final admission has already done steps 5 and 6, checking the real projection's worker provenance. Each owning module's test shows its step taking effect without a commit (for worker accounting, `inspected`). Whether to stop publishing them early is a follow-up.

*Alternative rejected:* **relocating the 1,171-line method as is.** It would still reach into every module's state, which is the coupling this change removes.

### D10. The event pump stays in the coordinator, with an explicit dispatch order

The pump is rewritten so that each event is handed to the modules in one visible order. Ordering between modules is then a reviewable list instead of an accident of statement placement.

*Alternative rejected:* **extracting the pump.** Fan-out across modules is the coordinator's job. A separate pump module would need every module's interface and would become the next god-file.

### D11. The coordinator keeps cross-cutting state; modules get narrow contexts

The coordinator keeps:

- the provider handle;
- the projections and their eviction (through the projection store, D12);
- the per-conversation admission lane;
- receipts;
- live and stopping turns;
- configurations;
- the activity signal;
- the optional task scheduler (`taskScheduler`, #625), which modules with timers or clocks receive through their context.

Each module receives a context containing only what it uses.

On eviction, the coordinator tells each module to forget the conversation. Each module decides what survives (D4/D16).

*Rule:* if a module needs much of another module's state, revisit the cut rather than widen its context.

*Alternatives rejected:*
- **One shared internals object passed to every module.** This rebuilds the god-object behind an extra indirection.
- **Modules holding a back-reference to `ChatAdapter`.** This creates cyclic ownership and makes the private fields reachable again.

### D12. Tests are replaced, not layered; fault injection goes through a projection store

Tests for extracted behaviour move into the module's colocated test and exercise the module's interface. Remaining coordinator tests drive status through provider events.

This PR removes `projectionForTests`, `pendingSteersForTests`, `retainedSettlementsForTests` and the 48 private-member casts.

Some tests need fault injection:

- the E2E harness's resync and state controls in `tests/e2e/server.ts` (about lines 620 and 645);
- the eviction test in `ui.test.ts` (about line 2530);
- the v2 provider tests that intercept `apply` or hold history-read fences;
- the provider tests that read projected rows directly (`antigravity/provider.test.ts`, `opencode/v2/worker-final-handoff.test.ts`, `opencode/v2/worker-outcome-race.test.ts`).

These tests use a new optional **projection store** that `ChatAdapter`'s options accept. The store creates and evicts per-conversation projections. Production uses the default store, which is today's LRU bounded by `maxProjections`, and it skips projections that still have subscribers. The coordinator still wires each projection's callbacks and handles the forget fan-out after an eviction.

The store is a declared dependency with two adapters: the default and a test store. It follows the precedent of the `taskScheduler` option (#625), an optional injected dependency that production leaves unset. Fault-only cases that need nothing from the coordinator move into `conversation-projection.test.ts`, as does `src/chat/adapter-withheld-marker.test.ts`, which already tests only the projection.

The shared fake provider (about 330 lines, `adapter.test.ts` around line 5685) moves to `tests/chat/fake-provider.ts`, per CLAUDE.md: `src/` is product code only.

*Alternatives rejected:*
- **Keeping the hooks.** They pin private shape, which is the cost that blocked the split.
- **Layering module tests on top of the existing adapter tests.** This doubles maintenance and leaves the 16,800-line test file in place.
- **A test-only subclass or exported internals.** These are reach-through hooks under another name.

### D13. Docs are aligned in the same PR

The PR updates:

- the chat entry in the CLAUDE.md `src/` folder map;
- ARCHITECTURE.md: the folder tour line "the adapter (queue/replay/receipts/recovery)" (:291–292), the `ConversationProjection.recover()` paragraph (:631), which gains the new location, the turn-token paragraph "The projection in `adapter.ts` is the only place that freezes, copies, seals, preserves or compares tokens" (:988), which names `src/chat/adapter/conversation-projection.ts`, and the `heldQueues` in `src/chat/adapter.ts` reference (:1144), which moves to `src/chat/adapter/dock.ts`;
- `tests/unit-timings.json`, refreshed with `bun run test:ci --update-timings`.

This change supersedes the archived statement in `2026-11-08-fix-worker-recovery-stream-overflow/design.md:36` that "`ConversationProjection` remains in `src/chat/adapter.ts`". Archived changes are history and are not edited.

### D14. Gate and release notes

Before opening the PR, the change must pass:

1. `bun run test:ci`;
2. `bun run typecheck`;
3. the whole Playwright suite (`bun run test:e2e`, both projects);
4. a cross-family review, with its findings fixed.

The PR is titled `refactor(chat): …`. If any fix under D1 touches behaviour present in the latest stable `v*` tag, the PR body carries a `BEGIN_COMMIT_OVERRIDE` block. The block lists the refactor plus one visible `fix(chat)` entry per such fix, so Release Please still reports each stable regression.

## Risks / Trade-offs

- [Hidden ordering dependencies between clusters surface when the pump or the history commit is split] → D10 and D9 make the order an explicit list. The coordinator tests drive real provider event sequences, and each commit runs the full unit suite.
- [Coverage is lost while tests move] → Tests are moved and adapted, not deleted. A test removed without an equivalent is called out in its commit message. The cross-family review checks for dropped coverage.
- [Circular imports between modules] → Modules import only `errors.ts`, `conversation-projection.ts` and their own context types. Only the coordinator imports every module. Typecheck runs at every commit.
- [Steering regressions in the Dock cut] → D4 lists the steering decisions to preserve. The Dock's module tests cover admission, withdrawal, the bound, discard and settlement retention. The steering E2E tests run in the full suite.
- [Concurrent fixes to `adapter.ts` conflict with the move] → One module per commit lets a rebase replay conflicts one cluster at a time. Land the PR promptly once green.
- [A context grows until a module is shallow again] → D11's rule applies: revisit the cut instead of widening the context.
- [The extra indirection costs performance on hot paths] → The pump and history reads only add function calls. The `@perf` project, which is part of the whole Playwright suite, guards frame and load budgets.

## Migration Plan

Single PR on `fix/refactor-2`, with commits in D2's order. Rollback is a revert: no persisted state, wire format or contract changes.

## Open Questions

None. Re-validation against merge `a01438f7` (upstream #625, #646, #647) raised four points, now resolved:

- **Immediate steering's owner:** the Dock (D4). It shares the steer bound, the steer errors and the admission table. An immediate steer is sent at once and never enters the Dock list, so the glossary's Dock definition is unchanged.
- **Outcome-veto helpers' home:** `conversation-projection.ts`, under D3's shared-helper rule. Modules keep importing only `errors.ts` and `conversation-projection.ts`.
- **The history reader's name:** `history-reader.ts`. It reads native history but produces Uatu's displayed conversation, and `src/chat/opencode/v2/native-history.ts` already exists.
- **`steerRefusals` growth:** `forgetActivity` never clears a conversation's refusal notices. This is fixed as a D1 fix in its own commit, starting with a failing test.

## Follow-ups

- Decide whether a stale, failed or refused history read should stop publishing D9's early effects. That includes the one tjakobsson/uatu#704 added, merged upstream and ported here in task 12.6: the whole-timeline read after a changed revert visibility withdraws contradicted children's attribution before the read commits (D9, item 3). It also includes the worker provenance and equal-row refresh written just before the projection's admission check (D9, items 5 and 6): a later read can use provenance from a read whose admission was refused.
