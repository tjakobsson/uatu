## ADDED Requirements

### Requirement: The chat adapter is a coordinator over cohesive modules

`src/chat/adapter.ts` SHALL hold the `ChatAdapter` coordinator and only the state shared across its concerns. Errors, the conversation projection, reversible history, interactions, background recovery, worker accounting, the Dock and history reading SHALL each live in their own module under `src/chat/adapter/`, with a colocated unit test. The split SHALL NOT change the wire contract and SHALL preserve behaviour, apart from deliberate bug fixes with regression tests.

#### Scenario: Each adapter responsibility has its own module
- **WHEN** `src/chat/adapter/` is inspected
- **THEN** it contains `errors.ts`, `conversation-projection.ts`, `reversible-history.ts`, `interactions.ts`, `background-recovery.ts`, `worker-accounting.ts`, `dock.ts` and `history-reader.ts`
- **AND** each of these files has a sibling `*.test.ts`

#### Scenario: The coordinator no longer declares moved code
- **WHEN** `src/chat/adapter.ts` is inspected
- **THEN** it declares neither `ConversationProjection` nor any of the adapter's exported error classes
- **AND** it does not re-export them
- **AND** it still exports `ChatAdapter`

#### Scenario: The revert-in-flight test has one owner
- **WHEN** `src/chat/` is searched for code that tests whether a reversible-history mutation or revert reconciliation is in flight for a conversation
- **THEN** that test is implemented once, in `src/chat/adapter/reversible-history.ts`
- **AND** every other caller asks that module rather than reading its state

#### Scenario: The split preserves behaviour and the wire contract
- **WHEN** typecheck, the full unit suite (`bun run test:ci`) and the whole Playwright suite (`bun run test:e2e`) run on the finished change
- **THEN** they all pass
- **AND** `api/contract.json`, `api/openapi.yaml` and `WORKSPACE_API_REVISION` are unchanged from the change's base

### Requirement: The chat adapter exposes no test-only reach-through hooks

`ChatAdapter` SHALL NOT declare members that exist only so tests can read or drive its private state. Tests SHALL exercise each module through its interface, or the coordinator through provider events. Tests that inject faults into a conversation's projection SHALL do so through the projection store that `ChatAdapter` accepts as an option, and production SHALL use the default store. Shared chat test harnesses SHALL live under `tests/`.

#### Scenario: The test hooks are gone
- **WHEN** `src/` and `tests/` are searched for `projectionForTests`, `pendingSteersForTests` and `retainedSettlementsForTests`
- **THEN** none is declared or called
- **AND** no test casts a `ChatAdapter` to reach one of its private members

#### Scenario: Fault injection goes through the projection store
- **WHEN** the E2E harness, the provider tests or the chat UI tests force a resync, hold a history read or evict a projection
- **THEN** they do so through a projection store passed in `ChatAdapter`'s options
- **AND** production code constructs `ChatAdapter` without a projection store, so it uses the default store

#### Scenario: The fake provider is a test harness
- **WHEN** the codebase is searched for the shared chat `FakeProvider`
- **THEN** it is declared in `tests/chat/fake-provider.ts`
- **AND** it is not declared in any file under `src/`
