Each numbered group lands as one commit, or as a short run of commits for the harness and test rewrites. Every group ends with typecheck and `bun run test:ci` passing. If you find a bug during extraction, fix it in its own commit, starting with a failing test. A fix that needs a wire or contract change is noted for a separate PR instead (design D1).

## 1. Shared test harness

- [x] 1.1 Move the shared `FakeProvider` (about 330 lines, `src/chat/adapter.test.ts` around line 5685) to `tests/chat/fake-provider.ts`, and import it from there in `adapter.test.ts`. Verify: `class FakeProvider` is not declared under `src/`
- [x] 1.2 Typecheck + `bun run test:ci` green

## 2. Errors

- [x] 2.1 Move the 23 exported error classes (`adapter.ts` lines 472–651) to `src/chat/adapter/errors.ts`, with `errors.test.ts` covering their names, codes and messages as callers rely on them. Verify: `adapter.ts` declares no `export class …Error`
- [x] 2.2 Update every importer of a moved error (`service.ts`, `agents.ts`, `src/server/routes.ts`, tests) to import from `src/chat/adapter/errors.ts` directly, with no re-export from `adapter.ts`. Verify: `grep` finds no error class imported from `chat/adapter"`
- [x] 2.3 Typecheck + `bun run test:ci` green

## 3. Conversation projection and the projection store

- [x] 3.1 Move `ConversationProjection` and the helpers it shares with the coordinator (the turn-token helpers `turnOf`/`withTurn`/`snapshotTurn(s)`/`orderedTurn`/`preserveClosedTurn`/`sealOpenTurns`/`turnEvidenceChanged`, `mergeInteraction`, `sameConversationItems`, `workerRecoveryAliases`, and the worker outcome-veto helpers at `adapter.ts` about 151–375) to `src/chat/adapter/conversation-projection.ts`. Update the tests that import `ConversationProjection` (`agents`, `composer`, `replay`, `projection`, `coalescer`, the v1 and v2 normalization tests). Verify: `adapter.ts` no longer declares `class ConversationProjection`
- [x] 3.2 Add the optional projection store to `ChatAdapter`'s options. The store creates and evicts per-conversation projections. The default store keeps today's `maxProjections` LRU and skips projections that have subscribers. The coordinator keeps callback wiring and the forget fan-out on eviction. Verify: a coordinator test confirms default eviction behaviour is unchanged
- [x] 3.3 Move fault-only projection cases (seed/recover/replace commits, resync publication, status transitions) out of `adapter.test.ts`, and the whole of `src/chat/adapter-withheld-marker.test.ts`, into `conversation-projection.test.ts`, exercising the projection directly. Verify: the moved tests pass and the originals are deleted
- [x] 3.4 Switch the non-adapter users of `projectionForTests` to a test projection store: the v2 provider tests (×27), the v2 worker-outcome-race (×3) and worker-final-handoff (×2) tests, `ui.test.ts` (×7, including the eviction case around line 2530), the v1 provider tests (×2), the Antigravity provider tests (×1), `service.test.ts` (×1), and the `tests/e2e/server.ts` resync and state controls (around lines 620 and 645). Verify: `projectionForTests` appears only in `adapter.ts` and `adapter.test.ts`
- [x] 3.5 Update the ARCHITECTURE.md bounded-commit paragraph (:631) so that `ConversationProjection.recover()` names `src/chat/adapter/conversation-projection.ts`, and the turn-token paragraph (:988) so that "the projection in `adapter.ts`" names the same path. Verify: both paragraphs name the new path
- [x] 3.6 Typecheck + `bun run test:ci` green

## 4. Reversible history

- [x] 4.1 Extract `src/chat/adapter/reversible-history.ts`. It owns the reversible history state, mutations and revert reconciliation, and exposes the revert-in-flight predicate once. Verify: `reversibleMutations` and `revertReconciliations` are no longer fields of `ChatAdapter`
- [x] 4.2 Replace the six hand-written revert-in-flight checks (around lines 5320–5321, 5943, 6428, 6480, 6537) and the `deliveryPaused` branch (3931–3932) with the module's predicate. Verify: the conjunction appears only inside `reversible-history.ts`
- [x] 4.3 Move the reversible-history tests into `reversible-history.test.ts` and drive them through the module interface. Verify: the moved tests pass and the originals are deleted from `adapter.test.ts`
- [x] 4.4 Typecheck + `bun run test:ci` green

## 5. Interactions

- [x] 5.1 Extract `src/chat/adapter/interactions.ts`: the permission and question registry, creation timestamps, announcement ticks, mirroring to parents, announcements and notification observation. Until group 7, parent lookups come from the coordinator's context. Verify: `publishedQuestions`, `questionReads`, `announced` and `pendingInteractions` are no longer `ChatAdapter` fields
- [x] 5.2 Move the permission and question tests (including the #596 approval regressions) into `interactions.test.ts` and drive them through the module interface. Verify: the moved tests pass and the originals are deleted
- [x] 5.3 Typecheck + `bun run test:ci` green

## 6. Background recovery

- [x] 6.1 Extract `src/chat/adapter/background-recovery.ts`: background work, recoveries, readiness and generation state, stop/release/cancel/`taskOutput`, the worker outcome-veto staging, and the live background-task and scheduled-wakeup readers that history reads use. Its timers and clock come from the coordinator's task scheduler through its context. Verify: `backgroundWork`, `unresolvedBackgroundWork` and `backgroundRecoveries` are no longer `ChatAdapter` fields
- [x] 6.2 Move the background-recovery tests, including `src/chat/adapter-counter-retry.test.ts` (#625), into `background-recovery.test.ts`. Verify: the moved tests pass and the originals are deleted
- [x] 6.3 Typecheck + `bun run test:ci` green

## 7. Worker accounting

- [x] 7.1 Extract `src/chat/adapter/worker-accounting.ts`: child usage, models, prompts and transcripts, launcher accounting, attribution epochs and reconstruction, and the attribution, launcher and transcript helpers (around `adapter.ts` :7861 onward). Verify: the `child*` and `attribution*` maps are no longer `ChatAdapter` fields
- [x] 7.2 Move the session-parent tree (`sessionParents`, `parentOf`, `isChildOf`) into worker accounting, and rewire interactions and the pump to query it there. Verify: interactions' context no longer takes a parent lookup from the coordinator
- [x] 7.3 Move the worker-accounting and attribution tests (including the #572 worker-activity regressions) into `worker-accounting.test.ts`. Verify: the moved tests pass and the originals are deleted
- [x] 7.4 Typecheck + `bun run test:ci` green

## 8. Dock

- [x] 8.1 Extract `src/chat/adapter/dock.ts`, which owns all Dock state:
  - held and dormant messages;
  - pending steers;
  - steer settlements, delivered and admitting steers, inbox reads;
  - published paused messages, clocks and timeouts;
  - `settledTurns`;
  - immediate steering: `immediateSteers` and `steerRefusals` (design D4).

  It also owns the steer lifecycle: admit, withdraw, inbox deltas, reconcile, held delivery and queue publishing, and the immediate-steer dispatch and settlement. It tells the coordinator's `cancel` whether an immediate steer is in flight. The coordinator passes it the admission lane, dispatch, projection access, configuration, receipts and the revert-in-flight predicate, and it reports status changes, dispatch, abort and forget to the Dock. Verify: none of these fields remain on `ChatAdapter`
- [x] 8.2 Check the cut against the opencode-v2-steering decisions D1, D3, D6, D7, D11, D14 and D16. In particular:
  - admission and withdrawal run in the coordinator's lane;
  - the bound counts steers plus held messages in one place;
  - settlement markers survive projection eviction within the retention bound.

  Also check immediate steering against `add-antigravity-chat` D9: a refusal restores the draft, a late or unknown outcome is never resent, and refusal notices reach the latest history page. Verify: `dock.test.ts` has a case for each
- [x] 8.3 Move the Dock, steer and held-queue tests into `dock.test.ts`, and remove `pendingSteersForTests` and `retainedSettlementsForTests`. Verify: neither name appears in `src/` or `tests/`
- [x] 8.4 Update ARCHITECTURE.md (:1144) so that workspace-held prompts name `src/chat/adapter/dock.ts`, and use the GLOSSARY's Dock vocabulary. Verify: no `heldQueues` in `src/chat/adapter.ts` reference remains
- [x] 8.5 D1 fix, in its own commit before the extraction: `forgetActivity` clears a conversation's `steerRefusals` notices. Start with a failing test. Verify: the test fails on the base and passes after the fix
- [x] 8.6 Typecheck + `bun run test:ci` green
- [x] 8.7 D1 fix, in its own commit: the Antigravity provider reports a session its listing no longer holds as a `deleted` lifecycle event, once, so `forgetActivity` reaches a deleted Antigravity conversation too (its refusal notices, admission fences, live turn, interactions and background recovery). A logged-out listing, a session created here and not listed yet, and one never known report nothing. Start with a failing test. Verify: the provider and coordinator tests fail on the base and pass after the fix
- [x] 8.8 D1 fix, in its own commit: the Antigravity provider runs one listing at a time, and callers arriving while one runs share the next, so pruning follows the order agy read its sessions. This replaces the start-order numbering of `a1b933d7`, which a slowly starting listing process defeated: an older reading applied last pruned, and reported deleted, a live session a newer reading had found. Each caller still gets a listing that started after it asked, which the fresh-listing check before a load relies on. Start with a failing test. Verify: the slow-start provider test fails on the base and passes after the fix, and the 8.7 and `a1b933d7` tests still pass
- [x] 8.9 D1 fix, in its own commit: conversation removal retires the Dock's unsettled immediate steers, so a refusal or acceptance the agent gives afterwards neither recreates a refusal notice nor records a row in the removed conversation. Projection eviction retires nothing (D16). Start with a failing test. Verify: the Dock tests for each route (confirmation refused or accepted, late admission, admission within its bound) fail on the base and pass after the fix, and an eviction test shows a late refusal still reaches the snapshot
- [x] 8.10 D1 fix, in its own commit: the Antigravity provider keeps the listing slot taken until the queued listing takes it over. A listing cleared its slot a few microtasks before the queued one started, so a caller arriving in that gap started a listing beside the queued one, and overlapping listings can report a false deletion (8.8). That caller now shares the queued listing, which still starts after it asked. Start with a failing test. Verify: a provider test that asks for a listing as the held one settles sees agy read three listings on the base and two after the fix, never two at once
- [x] 8.11 D1 fix, in its own commit: conversation removal also removes the refusal notices already published into the conversation's projection, through the projection's remove path, so subscribers and replay drop them. 8.5 cleared only the Dock's cache, so a conversation that returned before its projection was evicted showed no refusal on a history read but kept it in a subscription's snapshot and in a reconnect's replay. Projection eviction still clears nothing (D16). Start with a failing test. Verify: the coordinator removal test (left the workspace, deleted) fails on the base for the subscription snapshot and for a reconnect from before the refusal, and passes after the fix
- [x] 8.12 D1 fix, in its own commit: a history read adds the Dock's steer-refusal notices to its latest page after its last await, at commit, rather than before its permission, question and revert-boundary awaits. A conversation removed while the read waited had its notices retired (8.11), and the read's commit then seeded them back into the projection, so a returning conversation's subscription snapshot showed a refusal that replay had removed. The rest of the read still commits, as for a conversation that leaves the workspace mid-read, and D9's commit order is unchanged. Start with a failing test. Verify: the coordinator test that holds a read at its permission listing, removes the conversation (left the workspace, deleted) and lets the read commit fails on the base and passes after the fix
- [x] 8.13 D1 fix, in its own commit: the Antigravity provider, reporting a session deleted (8.7), also retires the conversation as an unexpected exit does: its permissions are abandoned, its turn ends with undecided steers unknown, its process is released and its history dropped. Before, the process and its seeded history stayed, so a steer the process accepted later added its row there, and a returning id was served that stale history. Start with a failing test. Verify: the provider test that drops a conversation from the listing with a steer not yet taken in fails on the base (the steer is accepted, and the returning id's history shows it) and passes after the fix (unknown, and a fresh load)
- [x] 8.14 D1 fix, in its own commit: the Antigravity chooser and lookups share the listing running instead of queueing for the next. Since 8.8, every caller waited for a listing that started after it asked, the previous listing's process start and teardown included, so two overlapping ~17 s listings no longer fitted the browser's 30 s read budget. Only a load (D10's fresh-listing check) and the login recheck before a prompt still wait for a listing that starts after they ask; listings still never overlap. Start with a failing test. Verify: a provider test whose chooser read and lookup arrive during a held listing sees agy read one listing on the fix and two on the base; the 8.8 and 8.10 ordering tests, driven through a load, still pass
- [x] 8.15 D1 fix, in its own commit: a deleted conversation's warm projection no longer stays running. The Antigravity provider ends a dropped conversation's turn (8.13) after the listing has removed the session, so the event pump's session lookup rejected that end, and removal cleared only the live-turn record. An id that returned before eviction then read as running and held the next prompt in the Dock. Removal by deletion now fails a projection whose turn is live, after `forgetActivity`, so the Dock keeps its held messages (D4) and the activity summary changes once. Start with a failing test. Verify: the provider test that drops a running conversation from the listing and brings it back (not running, the next prompt dispatched at once) and the coordinator test that deletes a running conversation with a held message (projection failed, message still held, nothing sent) fail on the base and pass after the fix

## 9. History reader

- [x] 9.1 Extract `src/chat/adapter/history-reader.ts`, which owns paging, coverage, the revert boundary and the cursor (including `encodeHistoryCursor`/`decodeHistoryCursor`). Verify: `readHistoryWithQuestions` no longer exists in `adapter.ts`
- [x] 9.2 Give each module (reversible history, interactions, background recovery, worker accounting, Dock) a staging step: preparation without visible side effects, apart from the early effects D9 names, plus a commit. The reader commits the projection and then every stage synchronously, in one fixed order, with no `await` after final validation. Background recovery's outcome-veto stage feeds the projection commit itself (veto-only rows and covered launch witnesses for `recover()`), and the Dock's stage includes the steer-refusal notices on the latest page. Verify: a `history-reader.test.ts` case shows that a failed or stale read commits no stage
- [x] 9.3 Move the history-read tests (including the #611 regressions and the bounded-commit cases) into `history-reader.test.ts`. Verify: the moved tests pass and the originals are deleted
- [x] 9.4 Typecheck + `bun run test:ci` green

## 10. Event pump and coordinator

- [x] 10.1 Rewrite the pump in `adapter.ts` to dispatch each provider event to the modules in one explicit, commented order. Verify: the pump body is a dispatch list, with no inline cluster logic
- [x] 10.2 Confirm that the coordinator holds only cross-cutting state: the provider handle, the projection store and eviction, the admission lane, receipts, live and stopping turns, configurations, the activity signal and the task scheduler. Also confirm that each module's context holds only what that module uses. Verify by reading the `ChatAdapter` field list
- [x] 10.3 Update the chat entry in the CLAUDE.md `src/` folder map and the ARCHITECTURE.md folder tour (:291–292) to describe the coordinator and the `src/chat/adapter/` modules. Verify: both name every module
- [x] 10.4 Typecheck + `bun run test:ci` green

## 11. Hook removal and coordinator tests

- [x] 11.1 Rewrite the remaining `adapter.test.ts` tests to drive status through provider events instead of `projectionForTests`, and remove the 49 private-member casts. Verify: `grep` finds no `as unknown as` access to `ChatAdapter` private members
- [x] 11.2 Delete `projectionForTests` from `ChatAdapter`. Verify: `projectionForTests` appears nowhere in `src/` or `tests/`
- [x] 11.3 Typecheck + `bun run test:ci` green

## 12. Integration checks and PR preparation

- [x] 12.1 Refresh `tests/unit-timings.json` with `bun run test:ci --update-timings`, then rerun `bun run test:ci`. Verify: green, with the new module tests listed
- [x] 12.2 Run the whole Playwright suite with `bun run test:e2e` (both `e2e` and `perf` projects). Verify: green. Result: 2,020 passed; one pre-existing load flake, `chat.e2e.ts:274` (17 of 80 stressed runs fail here, 16 of 80 on the pre-refactor base; the spec file is unchanged)
- [x] 12.3 Check that `api/contract.json`, `api/openapi.yaml` and `WORKSPACE_API_REVISION` are unchanged from the base. Verify: `git diff upstream/main -- api/ src/shared/version.ts` (this fork's `main` lags upstream) shows no contract or revision change
- [x] 12.4 Run `openspec validate split-chat-adapter --strict` and `bun test tests/openspec-discipline.test.ts`. Verify: both pass
- [x] 12.5 Run a cross-family review of the full branch and fix every accepted finding. Verify: re-run the gate commands above after the fixes. Result: the four D9 early-effect findings are kept as pre-split behaviour, documented and pinned by tests, with a follow-up in design.md; the gate re-run moves to 12.6
- [x] 12.6 After #704 merges upstream: fetch upstream, merge `upstream/main` into this branch, and port #704's `adapter.ts` history-read changes into the `src/chat/adapter/` modules (no re-exports; tests stay with their module). Then re-run the gate and a fresh cross-family review. Verify: the gate commands above pass and the review's accepted findings are fixed. Result: merged `upstream/main` at `6edc572d`, porting #703's and #704's `adapter.ts` hunks into the coordinator, `history-reader.ts`, `background-recovery.ts`, `dock.ts`, `worker-accounting.ts` and `conversation-projection.ts`, and their tests into the owning modules' tests. #704's whole-timeline withdrawal joins D9's early effects. Typecheck, `openspec validate --strict` and the openspec discipline test pass. `bun run test:ci` ran under another session's Playwright load; its 9 failures and 2 errors were timeouts plus the known `site/site.test.ts` EXDEV, and every failing file passed alone three times. The chat Playwright specs (`chat.e2e.ts`, `chat-range-refresh`, `chat-opencode-background`, `chat-panels`) passed apart from the `/reload` flakes `chat.e2e.ts:244` and `:274`, which fail 5 of 40 stressed runs on both `upstream/main` and the merge. Not run here: the whole Playwright suite, and the fresh cross-family review, which is left as a separate step. Follow-up: review round 2 (Claude and Sol) led to worker provenance and equal-row refreshes joining D9, background recovery's progress map going private, the stream handles' rename and the Antigravity deletion fix; round 3 (Claude only, because Sol hit its usage limit) led to the Antigravity listing race fix. The whole gate then ran at `58e6f909`: typecheck and OpenSpec pass; `bun run test:ci` 13,642 pass, failing only on the `EXDEV` environment test and a load timeout that passes alone; `bun run test:e2e` 2,404 pass, and each of its 6 failures either also fails on `upstream/main` or passes alone. `chat-steering.e2e.ts:796` failed only during an external load spike, and 0 of 120 WebKit runs on each tree under matched load
- [ ] 12.7 For each D1 fix, decide whether the broken behaviour exists in the latest stable `v*` tag. Draft the PR, titled `refactor(chat): …`. If any fix touches stable behaviour, the body carries a `BEGIN_COMMIT_OVERRIDE` block listing the refactor plus one visible `fix(chat)` entry per such fix. Verify: the PR body lists the checks run, the deferred contract fixes (if any) and the override decision. Result so far: five fixes (`9dfa6c44`, `ea701662`, `a1b933d7`, `bdaf0eba`, `953b8fa6`) change code that is not in v0.8.0; the slash-menu fix (12.8) changes behaviour v0.8.0 has, so the body needs the override with one visible `fix(chat)` entry; no contract fixes were deferred
- [x] 12.8 Make the gate fully green, as the owner required (no exception for failures that `main` shares). Test-only fixes: `site/site.test.ts` builds inside the repo so Astro's rename stays on one filesystem; the plan-reset label test runs on a fixed clock (#733); the WebKit scrollback flow anchors on the settled wheel scroll (#732). D1 fix, in its own commit with a failing test first: a slash menu dismissed with Escape stays closed when the command-list refresh it started lands, so the next Enter sends instead of choosing a command (present in v0.8.0). Verify: each fixed test passes repeated runs alone, and the new regression test fails before the fix
- [ ] 12.9 Full gate on the final head with zero failures, and a review-loop round that comes back clean. Verify: `bun run typecheck`, `bun run test:ci` and `bun run test:e2e` pass in full on the same head

## Workflow follow-up

- Archive the change after the PR merges, and sync the `module-structure` delta into the main spec.
