## 1. Prompts sent within a turn

- [x] 1.1 Read a person's queued prompt as their message and keep other sessions' and Claude Code's own out, verified in `src/chat/claude/transcript.test.ts`
- [x] 1.2 Leave the prompt out of the reversible turns, verified in `src/chat/claude/transcript.test.ts`
- [x] 1.3 Mark the message `withinTurn`, offer no Revert on it and refuse a revert naming it before interrupting work, verified in `src/chat/timeline-renderer.test.ts` and `src/chat/adapter/reversible-history.test.ts`
- [x] 1.4 Accept the field in the browser's validator and publish it in the workspace API contract, verified in `src/chat/validation.test.ts` and by `bun run scripts/validate-api.ts`
