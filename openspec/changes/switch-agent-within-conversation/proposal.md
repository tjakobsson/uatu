# Proposal

## Why

Today, changing coding CLIs means starting a new conversation and reconstructing the context by hand. A reader should be able to ask Claude Code to review work done by OpenCode, then return to OpenCode with the review in context, without leaving the conversation.

## What Changes

- Choose another CLI from the agent name in the Chat header. The choice stays local until **Send**. Keep the title, draft, selection and timeline; mark each accepted switch in the transcript.
- Switch only between turns when no work, requests, pending input, scheduled wakeups or staged history changes remain. Explain blockers. Keep each CLI's configuration and native session separate. Undo and Revert stop at the latest switch, even when returning to an earlier CLI.
- Send a bounded handoff with the next request. Prioritize the original request, recent exchanges, attached text and useful activity outcomes. Catch a returning CLI up on what it missed. Never shorten the new request to fit history.
- Add read-only `thread_read` to Uatu's existing MCP registry for omitted context. Require working, conversation-scoped lookup on Claude Code, OpenCode 2.x and Antigravity. Leave legacy OpenCode 1.x unchanged.
- **BREAKING**: A conversation's stable ID no longer tells clients which agent will receive the next prompt. Report the active agent explicitly, retain native ownership behind it and reject stale mutations rather than sending them to a different CLI.

## Capabilities

### New Capabilities

- `chat-handoffs`: How a switch takes effect, what context crosses providers and what the receiving CLI can retrieve.

### Modified Capabilities

- `chat-agents`: Separate the visible conversation from its native sessions, allow agent selection after creation and list each conversation once.
- `opencode-chat`: Preserve native history under a shared timeline, make the header agent selectable and limit reversible history to the latest segment.
- `antigravity-chat`: Give new and resumed ACP sessions access to the shared history tool and distinguish native sessions from chooser entries.

## Impact

Changes span the workspace chat router, adapter admission, provider transports, workspace state, history pagination and live replay, the web Chat surface, Hub-routed actions and the versioned API contract. Native transcripts stay with the CLIs. Uatu stores links and delivery metadata outside the repository, not a second transcript. The pending `add-html-view-and-agent-render` change excludes Antigravity from Uatu tools; its spec must be reconciled in archive order. No user MCP setup or CLI login change is intended.
