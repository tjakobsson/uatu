# Design

## Context

The V2 `SessionMoved` payload names the destination in `data.location.directory`; the optional event location is not a substitute. The provider already uses moves to invalidate worker evidence. The adapter tracks live turns independently of the visible conversation list. Filtering the list alone cannot clear those turns.

## Goals / Non-Goals

**Goals:** Keep the switcher, conversation picker and pending sends consistent when a move is observed. Preserve other conversations and OpenCode's stored history.

**Non-goals:** Initiating moves, moving drafts between workspaces, switching tabs, forwarding provider events across independent servers, or replacing worker verification with the experimental jobs API.

## Decisions

1. Normalize the destination before ordinary envelope filtering. A departure withdraws local state without carrying foreign content. Do not treat it as a synthetic completion: that could send a held message.
2. Verify an arrival through the scoped session record and a bounded active-session read, in event order. Use the record for title and parentage, not a guessed top-level entry. Keep ordinary background recovery responsible for workers and pending interactions. Do not infer activity from titles, old history, or the move alone.
3. Retire local activity, pending operations and stale worker projections on departure. Retaining those rows as current lets stream recovery count the work again. Avoid global resets or changes to native worker state.
4. Register the native steer before locating attachments and check retirement immediately before dispatch. Cleanup must cover lookup errors and bounded eviction. An accepted or ambiguous transport outcome still belongs to the original request; do not retry it as new work.

## Risks / Trade-offs

- **A server misses the move.** OpenCode V2 does not replay events. Verify what independent workspace servers actually observe before claiming cross-server handoff. A failed list or incomplete read does not prove departure.
- **Activity reads race with later events.** Keep arrival checks bounded and ordered; verify the next terminal event wins. Never turn uncertain activity into a worker result or permission to stop.
- **Concurrent removal.** Exercise delayed lookups and replies with explicit barriers, including held messages. Check that the old workspace does not send input or revive activity after removal.
