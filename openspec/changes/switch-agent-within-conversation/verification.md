# Switch verification, 2026-12-30

## Live CLI round trip

`src/chat/real-handoff.integration.test.ts` passed in 38.85 seconds using an isolated workspace and synthetic messages. The test put distinct random facts past the automatic handoff limit, checked the actual native prompt did not include the requested fact, observed the MCP handler serving it and checked the agent's answer.

| CLI | Native turn | `thread_read` calls | Result |
|---|---|---:|---|
| OpenCode 2.7.0 | Original session | 0 | Seed accepted |
| Claude Code 2.1.358 | First visit | 2 | Correct omitted fact |
| Antigravity 1.6.5 | First visit | 2 | Correct omitted fact |
| OpenCode 2.7.0 | Original session resumed | 2 | Correct omitted fact |

The public ID stayed unchanged. After each switch the test invoked the same tool as the previous caller and verified refusal. The Claude SDK warned that the named, pre-approved MCP group does not invoke `canUseTool`; authorization is checked inside the handler. Antigravity received only the fixture group and one-use consent for its `thread_read` prompts. See [the standalone ACP probe](antigravity-probe.md) for new and resumed ACP process coverage.

The first three attempts stopped before completing the journey. They exposed differences between live and replayed Claude prompt IDs, provisional visual liveness after completion and the last presentation row versus the native history position. The successful run followed corrections. Across the probe and all attempts, 14 prompts reached providers; two additional requests stopped during source checks before dispatch.

## Browser and contract checks

- Playwright: 26 tests passed across `chat-switch`, `chat-inventory` and `chat-antigravity`, including Chromium desktop and emulated touch, reload and a second client. These journeys use scripted agents behind the real workspace router. The live test above uses the service, not a browser.
- `bun run typecheck`, `bun run api:validate`, and `openspec validate switch-agent-within-conversation --strict` passed. Redocly reported the pre-existing single-entry `WorkspaceConflict.allOf` warning.
- A parallel run covering Chat, Hub live broker and contract checks reported 9,213 passes and one failure in the isolated Chat UI suite (`lost withdrawal recovery distinguishes refused-409`). The focused rerun passed. This is not a full repository CI result.
- The subsequent focused run passed 1,045 tests across 24 files, including all 404 isolated Chat UI cases. The later route, worker and contract checks passed 231 tests. The final targeted timeline and worker tests passed 17 cases, including switched-stream recovery, task output ownership and nested subagent links. These runs overlap and are not additive.
- The Linux host build succeeded. Bun warned about the two existing `::highlight` selectors. No physical-device, macOS or full repository CI run was performed.

## Recovery follow-up

The live run above preceded the last recovery fixes. Offline tests now cover restart with no prior history, return visits with 500 later rows, provisional-session reuse after failed initialization, and OpenCode timeouts, disconnects, server errors and definite refusals. An independent focused review found no remaining allocation or dispatch defects. No additional provider prompts were used.

The parallel recovery run reported 4,045 passes and two failures. The new forward-seek test incorrectly expected an old worker backfill outside the requested range; it now verifies the one admitted message and passes. The existing worker-alias overlap test passed ten focused repetitions. The final rerun passed all 402 tests across the five focused history, handoff, switch and Antigravity files, all six browser switch journeys, typecheck and the build. The full parallel run was not repeated.

## Subsequent handoff checks

A later live run used OpenCode 2.7.0, Claude Code 2.1.358 and Antigravity
1.6.6. Each receiving CLI made two calls and answered with the omitted
fact. OpenCode resumed its original session. The previous caller was
refused at each switch. Across the probe and all attempts, 26 synthetic
prompts reached providers.

The final authorized run (36.71 seconds, four additional prompts, 30
total) repeated the journey on those versions after the admission and
replay changes. The seed used no tools. Claude Code, Antigravity and the
original OpenCode session each called `thread_read` twice and answered
with the requested omitted fact. The public conversation ID stayed fixed.

After each switch the harness used the same `thread_read` implementation
to check the live conversation against an independent synthetic binding.
Each side could read its own reference and neither could read the other's.
The retired caller was also refused. The harness made these negative
checks directly, not through model prompts. An offline router test
additionally covers both directions between two active conversations,
including page continuations.

## Spec dependency

The current base has no `openspec/specs/uatu-agent-tools/spec.md`. The pending `add-html-view-and-agent-render` change supplies it. Once that change has been archived, update **Claude Code and OpenCode 2.x receive Uatu tools** there to distinguish full registry access from Antigravity's history-only access. Keep OpenCode 1.x excluded. Do not archive that other change as part of this implementation.
