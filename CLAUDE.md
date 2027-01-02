# CLAUDE.md — agent guidance for uatu

uatu is a local Bun-served PWA that watches a docs tree and previews
Markdown / AsciiDoc with an embedded terminal.
See `ARCHITECTURE.md` for the deeper picture (runtime, request lifecycle,
state lifecycle, terminal subsystem, follow-mode rules, how-to-extend
recipes), and `docs/architecture/` for the detail of each area.

## src/ folder map

`src/` is organized by feature. Three entrypoint files live at the root
(`app.ts`, `cli.ts`, `styles.d.ts`); everything else is in a folder named
after the running app's region or a coherent domain.

**Read `src/<folder>/README.md` before working in that folder, and describe
new modules there.** The READMEs do not list every module; list the folder
before concluding that one does not exist. Architecture detail lives in `ARCHITECTURE.md` and
`docs/architecture/`.

- `app.ts` — SPA entry: DOM queries, init calls, event wiring
- `cli.ts` — CLI entry: `uatu hub` dispatch + the session child the hub spawns
- `styles.d.ts` — CSS module type declarations
- `index.html`, `styles.css`, `assets/` — HTML shell, CSS, bundled assets and fonts
- `chat/` — the agent chat surface and the per-agent stacks
- `cli/` — CLI parsing, usage and terminal output
- `debug/` — observability: cache and metrics
- `document/` — document and repository Git concerns
- `find/` — ⌘F and the active surface
- `github/` — GitHub pull request review: the session service and its browser half
- `hub/` — `uatu hub`, the self-hostable session server
- `ignore/` — ignore engine and its config
- `media/` — audio and video playback
- `preview/` — the right pane
- `pwa/` — PWA assets, notification enrollment, the hub's service worker
- `render/` — source to HTML
- `server/` — the session child's HTTP server building blocks
- `session-contract/` — the private Hub and session agreement
- `shared/` — cross-cutting helpers and wire contracts
- `shell/` — app-wide chrome and the `appState` singleton
- `sidebar/` — the left pane
- `terminal/` — the embedded xterm terminal
- `watchdog/` — heartbeat-driven hang recovery
- `zoom/` — media zoom shared by the preview and chat

Outside `src/`: `desktop/macos/` is **UatuCode Desktop**, the SwiftUI macOS
hub client (Xcode project `UatuCodeDesktop`). It is connect-only: no
embedded binary, no process supervision — it logs in to configured hubs
(session id in the Keychain, presented as `Authorization: Bearer` natively
and injected as the hub cookie for WebViews; see `ARCHITECTURE.md`). Its CI
is path-filtered (`.github/workflows/desktop-ci.yml`); it builds with plain
`xcodebuild`, no CLI build required.

## Conventions

- **`src/` is product code only.** Test harnesses live in `tests/`. The
  E2E Playwright server is at `tests/e2e/server.ts`, NOT in `src/`.
- **Tests are colocated.** `foo.ts` and `foo.test.ts` are siblings; no
  parallel test tree under `src/`.
- **Give new behavior its own module**, with its own stylesheet, test file,
  and fixtures, registered in shared files with one line per entry. Before
  growing a large module, editing a shared list or generated file, or
  syncing or stacking a branch, follow `CONTRIBUTING.md` → "Avoiding merge
  conflicts".
- **API changes add a changelog fragment.** Write each unreleased public API
  change as its own `api/changelog.d/<slug>.md` (format in the
  `api/CHANGELOG.md` intro); release prep assembles them into
  `api/CHANGELOG.md`. Public API revisions live in `api/contract.json`, which
  `src/shared/version.ts` reads; mirror them in `api/openapi.yaml`.
- **The HTTP route table is declared once** in `src/server/routes.ts`
  via `buildRoutes(deps)`. `cli.ts` (prod) and `tests/e2e/server.ts`
  (e2e) both call it with mode-specific deps. Internal Hub-facing routes
  (the ones only the Hub calls) are keyed by constants from
  `src/session-contract/paths.ts`; public and browser routes stay literal.
- **Hub and session code meet only in `src/session-contract/`.** Session
  code (`cli.ts`, `cli/`, `server/`, `terminal/`, `chat/`) does not import
  `src/hub/` for any part of that agreement, and Hub code reaches a running
  session only through its session link.
- **appState lives in `src/shell/state.ts`.** It's a module-level
  mutable singleton. Other modules import it directly; do not duplicate.
- **Cross-cutting helpers** like `escapeHtml` live in `src/shared/`.
  Don't reach into `app.ts` for them — that path has caused
  circular-import TDZ bugs.
- **`serve` is internal.** Users run `uatu hub`; a user-shaped `uatu serve`
  prints the hub bootstrap steps and exits non-zero. `serve` is reached only
  by the hub's spawn (`--exit-on-stdin-close`) and by source runs
  (`bun run src/cli.ts serve …`, e.g. `tests/e2e/base-path.e2e.ts`).
- **Client URLs go through `appUrl()`** (`src/shared/app-url.ts`) — never a
  root-relative `/api`/`/assets` literal; `shared/app-url-discipline.test.ts`
  enforces it. This is what makes a session relocatable under
  `--base-path` (which the hub relies on). Hub-level URLs go through
  `hubUrl()`, and a workspace's Hub page (`/s/<id>/`) through
  `hubWorkspaceUrl()`.
- **Run OpenSpec as `bun run openspec …`**, the version `package.json` pins.
  Where a generated OpenSpec skill says `openspec …`, use this command instead:
  a global install may be older. Refresh the skills with
  `bun run openspec:skills`, never by hand; CI checks them.
- **Tests never write into `openspec/`.** E2E screenshots and evidence
  reports go to Playwright's `test-results/` and the HTML report through
  `tests/e2e/evidence.ts`. Screenshots are opt-in: `captureScreenshot` and
  the per-file screenshot helpers built on `evidenceRequested()` do nothing
  unless `UATU_E2E_EVIDENCE=1` (attach to the report),
  `UATU_E2E_SCREENSHOTS_DIR` or the gallery's `UATU_CAPTURE_CHAT_SCREENSHOTS=1`
  is set; a test must never depend on a screenshot. A change's `screenshots/` folder
  is PR evidence, assembled at PR time by running the relevant suite with
  `UATU_E2E_SCREENSHOTS_DIR=openspec/changes/<change>/screenshots`; it
  travels with the change to the archive. `tests/evidence-discipline.test.ts`
  fails any test that names a change folder.
- **Gallery regeneration is opt-in.** Standard tests leave committed evidence
  unchanged; explicitly requested gallery refreshes use the commands in
  `docs/screenshots/opencode-chat/README.md`.
- E2E tests live in `tests/e2e/` under feature-named files
  (`mermaid.e2e.ts`, `sidebar.e2e.ts`, `document-tree.e2e.ts`, etc.) —
  there is no monolithic `uatu.e2e.ts`.
- **Prefer e2e tests for user-facing behaviour.** Verify a UI change with a
  Playwright test that drives it with real clicks and keys at desktop and
  touch sizes. Keep unit tests for pure rules (parsers, classification,
  contracts, Git readers).
- **The follow-mode capability** owns the Follow toggle, its four rules
  (Rule A user click, Rule B chip click, Rule C/D file event), and the
  `TreeView.withProgrammaticUpdate(fn)` guard that distinguishes real
  user clicks from library-fired callbacks. Spec at
  `openspec/specs/follow-mode/spec.md`.
- **Document updates are incremental.** Serve the shell while discovery runs.
  Use the observer's events and supplied stats to update the index; ordinary
  edits and idle timers must never initiate a whole-tree scan. File delivery
  and Source/Rendered content must not wait for Git. Only full snapshots may
  be coalesced in the Hub queue; dropping a document patch loses its predecessor.
  Browser preview and provenance work must check file revision and selection
  ownership before updating content or caches.

## Release-note discipline

- Public release notes describe the user-visible delta from the latest stable
  `v*` tag. Git history may retain the feature work and subsequent corrections
  that produced that final behavior.
- Before preparing or merging a `fix` PR, determine whether the broken behavior
  exists in the latest stable release. Stable regressions remain visible
  `fix(...)` entries. A correction that only stabilizes functionality added
  after the latest stable tag keeps its truthful `fix(...)` PR/commit title,
  but the PR body must contain a Release Please override before squash merge:

  ```text
  BEGIN_COMMIT_OVERRIDE
  chore(scope): stabilize the unreleased feature before release
  END_COMMIT_OVERRIDE
  ```

- Routine dependency updates are `chore(deps)` and hidden. Only dependency
  updates that remediate a known vulnerability use visible `fix(deps)` notes;
  name the security reason rather than merely the version bump.
- Curate generated notes through overrides on the source PR, not by editing the
  Release Please PR. If an override is added after merge, rerun the Release
  Please workflow so it rereads the merged PR body.

## Commands

- `bun run dev` — dev hub at `http://127.0.0.1:4702/` (`dev/hub.json`, user
  `dev` / password `dev`) with `testdata/watch-docs` registered and opened
- `bun test` — unit suite, one file at a time (about 3 min on a CI runner)
- `bun run test:ci` — the same suite in parallel, and what CI's required
  `unit` job runs: `scripts/test-ci.ts` runs `bun test --parallel=N` (N
  worker processes, each file isolated) with `tests/unit-timings.json`
  starting the slowest files first; the longest file,
  `src/hub/worktree-lifecycle.integration.test.ts`, sets the floor (4
  workers on a 6-core laptop took about 70 s, against about 280 s one file
  at a time). Under that contention a test must wait for the event it asserts
  on (a process exit, a pump that has handled an event), never for a fixed
  delay, and a test driving real processes or real Git may need a budget
  above the 5 s default.
  Refresh the timings with `bun run test:ci --update-timings` when files
  move a lot
- Worker count, for `test:ci` and Playwright alike: one per available core
  (`os.availableParallelism()`), from 1 to 8, so CI's 4-core runners get 4.
  `UATU_TEST_WORKERS=<n>` sets it exactly, past 8 too (up to 1000). One helper,
  `scripts/test-workers.ts`; `scripts/playwright-policy.test.ts` holds the
  policy. The ceiling limits load, not ports: e2e ports are per worker slot,
  and every e2e run refuses a resolved count (including `--workers`) whose
  port ranges would overlap or include browser-blocked ports (≤ 10080)
  (`checkPortLayout` in `tests/e2e/ports.ts`); the host's ephemeral range is
  not checked
- When developing Uatu inside a Hub-managed workspace, credential tests may
  discover Uatu's projected Git/SSH wrappers. Use a clean tool environment for
  those tests; do not change product behavior to accommodate nested projection.
- `bun run test:e2e` — the whole Playwright suite, both projects (about 870
  tests, one worker per core up to 8, `fullyParallel`, retries only on CI).
  CI splits the `e2e` project into four legs (`UATU_E2E_LEG=k/4`, see
  `playwright.config.ts` and `scripts/e2e-legs.ts`): whole spec files packed
  largest first by the per-file worker milliseconds in
  `tests/e2e-timings.json`, a file missing from it weighing the median. LPT
  on the seed data predicts about 9–11 min per leg on a 4-core runner. CI runs
  `perf` in its own job, then merges their blob reports into one HTML report.
  Unset, `UATU_E2E_LEG` runs the whole project. Refresh the timings when files
  move a lot: `gh run view <run-id> --log > run.log` for one or more green
  runs, then `bun run scripts/e2e-timings.ts run*.log`
- `bun run test:e2e:perf` — only the `perf` project: tests tagged `@perf`
  that hold a frame, interaction, or load budget (chat-follow-stability,
  the long-output shell test, hub-live-stream), at most 2 workers.
  `bun run test:e2e:no-perf` (the `e2e` project) skips them. Tag a new
  budget test `@perf`; make deterministic work counters its pass criterion
  and keep wall-clock time as evidence or a loose guard.
  The 2-worker cap counts only perf workers. In a combined
  `bun run test:e2e`, perf tests share the machine with the functional
  workers: on an 8-core machine up to 7 beside one perf worker, 6 beside two
  (CI's 4-core runners run `perf` in its own job). For the old load, run
  `bun run test:e2e:perf` alone or set `UATU_TEST_WORKERS=4`.
- `bun run bench:claude-transcript -- --gb <N> [--dir <disk path>] [--seed <file>] [--file <transcript>] [--max-rss <MiB>] [--keep] [--json]`
  — opt-in benchmark: generates an N GiB Claude transcript in a temporary
  directory (pass a disk `--dir` for large sizes; `/tmp` may be RAM-backed)
  and reports cold read, older page, resume crons and recovery scan time,
  bytes read, longest event-loop stall, peak RSS and heap after GC.
  `--max-rss` exits with an error when peak RSS exceeds the limit. Not part of
  `bun test`
- `bun run build` — compile the single-file `dist/uatu` binary
- `bun run check:licenses` — license audit
