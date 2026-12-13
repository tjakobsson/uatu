## 1. Review the existing implementation

This change was written after implementation. The provider, normalization, readout, UI, freshness and contract tests passed, as did six focused browser tests, type checking and API validation. The checklist is for reconciling that work with the retrospective spec during apply.

- [x] 1.1 Confirm both OpenCode providers declare `context-total` and preserve independently reported limits. Check the provider and `context-window.test.ts` results for full, partial and malformed catalogs.
- [x] 1.2 Confirm the latest call uses its own model and completed compactions invalidate earlier readings. Check the readout and normalization tests for missing capacity, model selection, live events and replay.
- [x] 1.3 Confirm the main and inline meters agree and expansion explains the input budget. Check the `chat-panels.e2e.ts` Astra case for a 52% reading, 74% prompt share and a live update to 51%.

## 2. Verify compatibility

- [x] 2.1 Check the Claude Code readout tests and the `chat-claude-polish.e2e.ts` context case for preserved prompt and session-report accounting.
- [x] 2.2 Verify the catalog validator and bundled-web revision against the freshness and contract tests, `bun run typecheck` and `bun run api:validate`. Confirm the compatibility notes in `api/CHANGELOG.md` match the implementation.
