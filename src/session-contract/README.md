# src/session-contract/

The private agreement between the Hub and a workspace session, server-only and imported by both sides (never by the browser bundle, never one side from the other).

## Modules

- `bootstrap.ts` — fd-3 policy bootstrap + readiness proof.
- `headers.ts` — what crosses the hop.
- `html-view-refusal.ts` — Uniform response to unauthorized HTML-view requests from the session or Hub.
- `link.ts` — the session link: the Hub's one handle to a running session.
- `paths.ts` — the `/s/<id>/` base path, the internal session paths, and `classifySessionPath`, which says what the Hub does with a session path.
- `policy.ts` — chat-policy signing and verification.
- `spawn.ts` — serve argv, stdio, ready-line formatter and parser (the spawn shape and ready line).
- `token.ts` — the session token.

## Tests

The real-process check is `session.integration.test.ts`; the test adapter is `tests/contracts/session-link.ts`.
