# Proposal

## Why

Claude Code can give Uatu enough information to show a cost, a draft for approval, or a warning without the reader ever seeing it. In particular, one incomplete usage response can suppress later plan limits for the rest of a live session (#466, #521), and question cards discard previews that may contain the entire draft (#755).

## What Changes

- Recover plan limits on the next valid read, even in the same live session. Distinguish an unavailable reading from a login without plan limits. Keep the last valid figures and their actual age during a failed refresh, and report conversation costs independently.
- Let readers inspect each Claude question option's preview before answering, including after reconnecting, without changing what the answer sends.
- Show concise warnings when Claude reports lost session writes, a tool permission denial, or a model refusal without fallback. Do not turn these reports into new requests or infer that the turn ended.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `claude-code-chat`: Define recovery from incomplete usage reads, readable option previews, and the three warning outcomes.

## Impact

The change touches Claude's provider and event normalization, shared chat types, the usage displays, question cards, and the published workspace API contract. It requires no new dependency, login, background polling, or model call. It does not change permissions, steering, transcript storage, or other agents' behavior.
