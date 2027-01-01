# Tasks

## 1. Recover usage without disturbing a running session

- [x] 1.1 Replace the live-session no-plan shortcut with per-answer classification shared by turn-end, manual, automatic and probe reads. In `src/chat/claude/provider.test.ts`, verify valid → inconclusive → valid on one query, an inconclusive first read, an explicit API-key response, and smaller but valid reports.
- [x] 1.2 Preserve the last successful plan and timestamp independently of the conversation ledger. Test restart recovery, costs without limits, and a timed-out or rejected read without resetting figures or double-counting totals.
- [x] 1.3 Guard provider and client usage adoption across account changes and overlapping reads. Test a delayed old answer, a restored report and switching back to a conversation holding the previous login's report.
- [x] 1.4 Carry failed refresh state separately from successful figures into `usage-pane.ts` and `plan-usage-readout.ts`. Test stale timestamps, retry, warning plus cost, and clearing failure on success. Cover new wire fields in the API contract and verify with contract tests.
- [x] 1.5 Document refresh and cost-only behavior in `docs/CHAT.md`. Verify both displays with desktop and touch Playwright fixtures in `tests/e2e/chat-claude-polish.e2e.ts`, including reload and recovery without another prompt.

## 2. Show what each question option contains

- [x] 2.1 Preserve optional preview text in Claude normalization, shared question types, pending-request recovery and the workspace API schema. Test mixed options, absent and malformed previews, recovered questions and unchanged answer payloads.
- [x] 2.2 Show escaped previews on focus or selection in the shared question card. Document the behavior in `docs/CHAT.md` and verify long multiline drafts, literal markup, keyboard and touch, multiple selections and submission in `tests/e2e/chat-question-readability.e2e.ts`.

## 3. Report Claude warnings

- [x] 3.1 Check the pinned SDK declarations and normalize lost writes, permission denials and refusals without fallback into distinct warning rows. Test all three with realistic fixtures, malformed records, duplicate delivery, replay where recorded, and subsequent activity without a synthetic turn end.
- [x] 3.2 Document warning meanings in `docs/CHAT.md`. Verify the rendered notices and unaffected permission, fallback and rate-limit behavior with browser fixtures, and confirm the three subtypes are handled in `bun run coverage:agents`.

## 4. Check the combined change

- [x] 4.1 Verify the workspace contract revision and changelog against the final wire changes. Run `bun run api:validate`, relevant contract tests, `bun run typecheck`, the affected chat tests and `openspec validate fix-claude-chat-reliability --strict`. Record results and any untested paths.

## Verification

- The focused unit and API contract suites passed; typecheck and strict change validation passed. API validation passed with an existing unused `WorkspaceConflict` warning.
- Desktop and touch Playwright fixtures covered usage recovery, question previews and warning rows. The SDK coverage report classified all three warning subtypes as dedicated.
- No live Claude account, paid model call or full repository CI run was used.
