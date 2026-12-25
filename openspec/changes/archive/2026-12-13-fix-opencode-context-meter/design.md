## Context

Uatu v0.8.0 counted prompt tokens against total capacity. The unreleased #629 switched the denominator to the input limit when smaller. Neither calculation matches [OpenCode 2.5.1's TUI](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/tui/src/util/session.ts#L46-L60), which also counts output and reasoning.

For the same Astra session, both the Uatu-managed server and the shared OpenCode server reported a 272,000-token input window, a 40,800-token reserve and a 231,200-token compaction trigger. Those observations describe one configuration. They are not constants for the UI.

## Goals / Non-Goals

Keep the meter consistent across history, live updates and the inline readout. Preserve prompt-based accounting for agents that use it, including Claude Code. OpenCode owns the timing and execution of compaction.

## Decisions

- Both OpenCode providers declare `context-total`. The shared readout uses this declaration rather than guessing from a model name or changing every agent's formula.
- Keep `contextLimit`, `inputLimit` and `outputLimit` independent in the internal catalog. Subtracting the output limit from capacity would invent an input limit for models whose limits overlap.
- Use the latest measured assistant call and its model. Ignore empty streaming placeholders. Treat a `context-compacted` notice as a boundary on replay and live updates, rather than matching summary text or showing a stale percentage.
- Explain the input budget on expansion. A fixed compaction percentage would be misleading because OpenCode can use a configured buffer and estimates the next request.

## Risks / Trade-offs

- **A smaller meter reading can hide an approaching compaction.** Show the prompt's share of a distinct input limit beside the model limits and explain why compaction can start early.
- **Cached clients reject unfamiliar model fields.** Bundled-web revision 6 refreshes those clients. Deploy or roll back the server and its bundled assets together. The public Hub and workspace revisions stay at 15 and 39; no stored data needs migration.
