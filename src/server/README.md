# src/server/

HTTP server building blocks; `Bun.serve` itself is assembled in `cli.ts`.

## Modules

- `file-index.ts` — path map, bounded classification and event batches.
- `file-observer.ts` — native recursive directory observation, shared subscriptions and bounded discovery; Chokidar is the polling/unsupported-platform fallback.
- `git-observer.ts` — event-driven Git metadata watch, plus the working tree for narrow roots and the content watcher's excluded paths.
- `media-delivery.ts` — indexed revision-bound range streaming.
- `media-http-boundary.ts` — the narrow shared Node response writer preserving media lengths/cancellation; other traffic keeps the private Bun listener and HTMLBundle/upgrade semantics.
- `navigation.ts` — navigation.
- `newest-document.ts` — incremental Follow catch-up.
- `port-probe.ts` — port probing.
- `render-dispatch.ts` — render dispatch.
- `repository-refresh.ts` — independent, paced Git collection, polling every 5 s only while the observer cannot watch.
- `roots.ts` — root resolution + one-shot scanning.
- `routes.ts` — single source of truth for the HTTP route table + the shared fetch fallback.
- `search.ts` — content sweep over the watched roots.
- `static-files.ts` — static files.
- `watch-session.ts` — the live-reload engine: coordinates incremental document updates and recovery.
