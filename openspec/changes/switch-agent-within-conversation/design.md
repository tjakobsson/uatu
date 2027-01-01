# Design

## Context

`MultiAgentChatService` in `src/chat/agents.ts` currently parses `<agentId>:<providerId>` on every conversation call. Each adapter owns its admission lane, Dock, native history, projection and replay cursor. The browser also uses the ID prefix as a fallback in `ui.ts` and `client.ts`. Changing that prefix would break saved selection, drafts and links. Passing one CLI's native ID to another cannot resume the work.

The reference is T3 Code's [portable handoff](https://github.com/pingdotgg/t3code/blob/edd2e3ecd3f99f1f449fd58101f9fbbac9adaee6/docs/user/portable-handoffs.md) and [return-to-provider logic](https://github.com/pingdotgg/t3code/blob/edd2e3ecd3f99f1f449fd58101f9fbbac9adaee6/apps/server/src/orchestration-v2/Orchestrator.ts#L11588-L11665). Uatu differs in one important way: its agents, not an application event store, own the transcripts.

## Goals / Non-Goals

**Goals:** Keep existing conversation links working, bound warm, verified history reads independently of transcript length, and make delivery, access and file rollback depend on verified native ownership.

**Non-goals:** Switching mid-turn, moving live processes, combining unrelated existing conversations, editing native transcript files, changing login or permission settings, enabling unrelated MCP groups for Antigravity, or changing the legacy OpenCode 1.x stack.

## Decisions

### 1. Keep the original public ID; link native sessions only on demand

Place a conversation coordinator above the qualified native router. A conversation with no link record is today's one-session conversation. At the first switch, keep its original qualified ID as the opaque public ID. Store a versioned record under the canonical workspace's private XDG state directory, outside the watched tree, following `attachment-store.ts`'s workspace scoping. Use transactional storage with unique membership, revision checks and atomic recovery across workspace processes. Store:

- The original ID and title, active binding, monotonic switch revision and an ordered sequence of segments. A segment is the contiguous run of turns between accepted switches.
- Each segment's qualified native session, start and end history positions, plus evidence to detect rewrites. A return to A after A → B adds another segment for A, not another copy of A's earlier messages.
- Per-session delivered boundaries, delivery identifiers and compact prompt-envelope metadata. Keep in-flight intent and bounded settled receipts, not prompt bodies, tool output or another transcript.

Deduplicate linked entries after the existing independent inventory timeouts, including late arrivals. Never join by title, timestamp or matching bare IDs. Use one conversation title, preserving renames across native auto-titles. Map native notifications and deep links back to the public ID. Preserve qualified IDs below the coordinator for provider calls, child requests, worker evidence, personal dismissals and render ownership. Reject direct mutations through hidden member aliases. A new public ID on first switch would require migrating every saved reference; browser-only grouping would disagree across devices.

### 2. Stage locally, then use one protected Send

Reuse the header identity and availability picker in `ui.ts`, not the creation action. Keep the staged target and its optional configuration in the local Composer, separate from the confirmed agent and the draft. Load catalogs by target with selection guards. Changing conversations, cancelling or seeing a conflicting revision invalidates stale staging without sending or losing the draft. Show the receiver and context sharing before Send. If another client switches underneath a draft, require explicit acknowledgement of the new destination before submitting it.

Extend the existing signed `POST …/conversations/:conversationId/prompts` body with a target and expected switch revision. Use the existing authenticated workspace, origin checks, caller-scoped request identity and Hub policy; never accept source history or native IDs from the client. Include a binding precondition for other mutations of linked conversations, including history, cancellation and Dock actions. Version zero denotes an unlinked conversation. Reject stale or missing preconditions on linked writes, even when A → B → A makes the current agent name look unchanged.

Serialize admission per public conversation with native adapter admission, not a second client-side busy flag. Check a matching receipt before evaluating staleness. Revalidate source and destination liveness, pending interactions, Dock, workers, wakeups and history boundaries inside admission. Unknown is not idle. Reject commands, unsupported attachments, stale targets and unavailable logins before handoff. Do not start a destination session on picker open.

Record a switch intent before allocating or resuming the target. Bind any provisional native session to that intent, suppress it in inventory and reuse it on a safe retry. Recheck readiness before dispatch. Record the destination's admitted request for tool attribution before a call can arrive. Publish one boundary, advance the delivered position and change active binding only after acceptance. Buffer early target events or reread from its admission cursor; on commit, invalidate inventory and resync the conversation topic. On definite refusal revoke provisional access and keep the original binding. On uncertain acceptance, reconcile the recorded request against native evidence before another send. Never guess from similar text, delete user history or retry an ambiguous operation automatically. A standalone switch endpoint would allow an empty switch to leak into other clients before Send.

### 3. Compose pages, not entire transcripts

Use the native history readers for each segment. Map public row references to the segment, qualified session and native item, including related references in deltas, tasks, interactions and history actions. Preserve pre-switch identities for the original segment. Use history positions, not wall-clock timestamps, to delimit successive visits. Seek directly to earlier segment ends with provider-supported page positions; add bounded seek support where tail-only reads cannot do that. Keep ordinary single-session reads on their current path. A page crossing a boundary fills only its remaining limit from the preceding segment.

Keep older-page positions valid across appends and switches; validate the referenced native prefix on use, returning changed-history conflict on structural rewrite. Refresh content edits in place. Mark unavailable segments explicitly and retry without discarding other segments. Never present an unverified range as complete or eligible for transfer. Fence replay by active binding and native generation, separately from pagination. On switch, resync through the existing Hub conversation topic, dropping late events from retired subscriptions. Aggregate usage once per native row; the context window and active controls belong only to the current session.

Enforce Undo, Revert, Redo and Restore at the current segment's lower bound **before** interrupting a turn or touching files. Check the actual target of implicit Undo as well as direct item IDs. Replacing the first reverted prompt in a segment must restore required handoff context if the native rollback removed it. A native checkpoint alone cannot define the boundary when the same CLI returns.

### 4. Share one filtered history reader between handoff and MCP

Read only visible, accepted conversation rows up to a verified boundary. Allow user text, attributed assistant text (label partial work), attached notes and excerpts parsed using `src/preview/quote.ts`, and a small set of outcomes: tool name and terminal status, command exit status, file operation and relative path. Exclude reasoning, tool payloads, assistant usage-only rows, attachment bytes and links to private blobs, pending or reverted content, interaction responses, child transcripts, side answers and earlier synthetic context. Never follow a file path to generate history.

For a first visit, select from the whole eligible range; for a verified resume, start after the last delivered native turn for that binding. Fall back to a fresh session and bounded context only on positive evidence that resume is impossible, not a transient failure. Prioritize the original request when missing, recent exchanges, notes before their excerpts, then outcomes. Keep chronological order after selection. Use a 16,000-token ceiling, reserving room for the new prompt, attachments, instructions, tools and response; use conservative UTF-8 byte estimates without reliable counts. Bound warm, verified history reads as well as output, with first-turn and recent-page reads plus references for skipped ranges. Never truncate the draft. Fail clearly if the new request cannot fit.

Deliver attributed historical data separately from the reader's instructions. Prefer a provider context channel; if inline delivery is required, use a delimited envelope with recorded delivery ID, byte extent and digest bound to the exact native prompt. Strip only verified Uatu-added content on live normalization, replay, title generation, copy, undo and later handoffs. A pasted lookalike is ordinary user text. Do not ask a second model to summarize or assume a model will call MCP before acting.

### 5. Add one MCP group and an Antigravity transport

Register `uatu-thread` beside `uatu-render` in `src/cli.ts`. Expose `thread_read` with bounded page and item-slice modes, opaque references, continuation, attribution and omission information. Resolve the conversation only from the verified native caller and its active or admitting binding. Never accept a workspace, path or conversation selector. Bind cursors to that conversation and visible range; recheck visibility and ownership before returning data. Revoke on failed admission, retirement, reload or teardown. A tool call during prompt admission must not wait on the lane that is waiting for the tool.

Use Claude's in-process SDK server and OpenCode 2.x's client MCP with their existing attribution and permission checks. Do not widen unrelated approvals. In Antigravity, replace the empty MCP list on ACP `session/new` and `session/load` with the history group only. First prove an actual `agy` discovery and call on both paths in an isolated test conversation. Prefer an ACP-supported per-process transport; when HTTP is advertised, use a short-lived authenticated loopback endpoint bound to that process. If ACP lacks HTTP MCP, keep ordinary chat available, explain the incompatibility and disable switching to that CLI. Bind a new process to its returned native session before serving reads. Revoke access and reap resources on idle, load failure, timeout, cancellation and shutdown. Never write CLI configuration or hand out a general workspace credential.

An ACP schema or a configured server is not proof of working tool calls. Block release if any supported CLI cannot perform a scoped read. A known incompatible target must not be offered as a working destination. If a link drops during ordinary chat, report the failure and reconnect without replaying the prompt.

## Risks / Trade-offs

- **A different provider receives conversation text.** → Name the destination before Send, disclose sharing and apply identical exclusions to automatic and on-demand reads. Text deliberately included by the user can itself contain sensitive information.
- **Native transcripts change outside Uatu.** → Verify range identity and ownership before reads or mutations, invalidate affected positions and report gaps. Do not infer completion or replay submissions.
- **A provider accepts just before a crash.** → Persist intent and correlate provider evidence. Keep unresolved deliveries visibly blocked rather than promise exactly-once execution without evidence.
- **A large thread spans many switches.** → Index segment boundaries; exercise bounded reads, stream recovery and the existing large Claude transcript budgets. A cold, changed, disconnected, oversized or evicted native history may require a scan or replay to validate positions. Reuse verified indexes for bounded warm page and MCP reads. Always bound the handoff and tool response; never persist a second transcript.

## Migration Plan

1. Ship the coordinator with lazy link creation. Unswitched conversations retain their IDs and native behavior. Update `api/openapi.yaml`, streaming schemas, client validation, runtime revision constants, contract metadata, examples and an `api/changelog.d/` migration fragment. Bump the workspace revision for changed ownership and mutation semantics; check the Hub contract separately if its published payload changes.
2. Before archive, reconcile the pending `add-html-view-and-agent-render` change's `uatu-agent-tools` exclusion. Once its base exists, update that requirement to allow the history group on Antigravity without implying render support. Do not edit the unrelated change or archive it here.
3. If rollback is needed, disable new switches while retaining linked reads and guarded routing. Preserve the link store and native transcripts. An older binary cannot reconstruct grouping or safely route linked writes; do not treat a blind downgrade as a migration.
