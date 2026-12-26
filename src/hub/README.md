# src/hub/

`uatu hub` — the self-hostable session server.

## Modules

- `activity-marks.ts` — the live broker's finished/viewed marks, persisted in the state dir.
- `agent-account-*.ts` — Settings → Agent accounts: the machine's OpenCode and Claude Code logins through the Hub's own short-lived agent runtimes, login attempts, loopback-redirect delivery, and the notice that tells running workspaces; the pane is `agent-accounts-pane.ts`. See [docs/architecture/agent-accounts.md](../../docs/architecture/agent-accounts.md).
- `auth.ts` — users + the server-side session store, one id over cookie/bearer transports + rate limit + CSRF.
- `backend.ts` — the SessionBackend seam + local-process implementation.
- `config.ts` — config.
- `hub-return.ts` — the pinned "← Back to <label>" on the dashboard, Add workspace and Settings, the stopped-session page's record of its location, and `hubUserScope`: the per-user storage scope the proxy names on session pages.
- `live-broker.ts` — refcounted child-topic subscriptions fanned out to every page's one `/api/hub/live` stream, plus one hub-lifetime activity watch per running workspace; it also owns per-user presence, see `presence.ts`, which holds pushes while a session page is visible.
- `live-sse.ts` — parses the child's SSE upstreams for the live broker.
- `main.ts` — process wiring.
- `pages.ts` — the Hub's HTML pages. `dashboard-page.ts` is the dashboard's browser logic, self-contained, embedded by source and tested by import, like `dashboard-groups.ts` and `agent-accounts-pane.ts`.
- `proxy.ts` — HTTP/WS proxy + token brokering.
- `registry.ts` — workspace registry (stable workspace slugs).
- `review-comments.ts` — Stores revisioned review comments per Hub user and workspace.
- `server.ts` — server assembly.
- `state-dir.ts` — the XDG state dir.
- `worktree-*.ts` — the linked Git worktree service: git probes, journal, reconciler, rename/delete guards, and its published JSON family at `worktree-api.ts`, `/api/hub/worktrees`. See [docs/architecture/hub.md](../../docs/architecture/hub.md).
