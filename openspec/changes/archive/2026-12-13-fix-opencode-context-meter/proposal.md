## Why

The same OpenCode conversation can show different context percentages in Uatu and the TUI. That makes a smaller input limit look like a restriction imposed by Uatu.

## What Changes

- Match the OpenCode TUI's latest-call token count and percentage of total model capacity.
- Show the prompt's share of the input limit in the expanded meter, alongside the reported limits and an explanation of early compaction.
- Stop showing pre-compaction usage once OpenCode reports a completed compaction.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `opencode-chat`: Specify how OpenCode's meter measures total usage and distinguishes it from the prompt budget.

## Impact

This retrospective records a fix already implemented in the working tree. It affects both OpenCode adapters, the internal model catalog and validation, the chat meter, and bundled-web compatibility. OpenCode still controls compaction. Other agents keep their own context accounting.
