# src/server/

HTTP server building blocks; `Bun.serve` itself is assembled in `cli.ts`.

## Modules

- `file-index.ts` — path map, bounded classification and event batches.
- `file-observer.ts` — native recursive directory observation, shared subscriptions and bounded discovery; Chokidar is the polling/unsupported-platform fallback.
- `frame-bridge-bundle.ts` — Bundles the bridge served to sandboxed frames.
- `git-observer.ts` — event-driven Git metadata watch, plus the working tree for narrow roots and the content watcher's excluded paths.
- `html-view-bridge.ts` — Injects the bridge and source lines into HTML responses.
- `html-view-tokens.ts` — Root- and mode-bound tokens with sliding expiration.
- `html-view.ts` — Serves workspace pages, assets and render wrappers under the [token route](../../docs/architecture/media-and-files.md#the-html-view-token-route).
- `media-delivery.ts` — indexed revision-bound range streaming.
- `media-http-boundary.ts` — the narrow shared Node response writer preserving media lengths/cancellation; other traffic keeps the private Bun listener and HTMLBundle/upgrade semantics.
- `navigation.ts` — navigation.
- `newest-document.ts` — incremental Follow catch-up.
- `port-probe.ts` — port probing.
- `render-dispatch.ts` — render dispatch.
- `render-paths.ts` — Resolves `render_open` paths against the file policy and index.
- `render-wrapper-css.ts` — Builds theme CSS for Markdown, AsciiDoc and SVG wrappers.
- `repository-refresh.ts` — independent, paced Git collection, polling every 5 s only while the observer cannot watch.
- `roots.ts` — root resolution + one-shot scanning.
- `routes.ts` — single source of truth for the HTTP route table + the shared fetch fallback.
- `search.ts` — content sweep over the watched roots.
- `static-files.ts` — static files.
- `watch-session.ts` — the live-reload engine: coordinates incremental document updates and recovery.
