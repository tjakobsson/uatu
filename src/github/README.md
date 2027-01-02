# src/github/

GitHub pull request review: the session child's service over `gh api`, its fakes, and the browser half. See [docs/architecture/pull-request-review.md](../../docs/architecture/pull-request-review.md).

## Modules

- `anchoring.ts` — whether a document Diff is the pull request's own diff (design D8).
- `api.ts` — reads `gh api` answers.
- `availability.ts` — whether GitHub takes writes now, and the stale-data wording (browser).
- `classify.ts` — statuses from the status line, headers and GraphQL errors.
- `client.ts` — the browser's `/api/github/*` client.
- `connect.ts` — the "connect GitHub" guidance (browser).
- `error.ts` — the routes' refusal type.
- `fake-data.ts` — the in-memory fake's seeds.
- `fake-large.ts` — a generated 250-file pull request, #650, for the e2e reset's `githubLarge`.
- `fake-repositories.ts` — the fake's data per repository: octo-org/uatu, atlas and handbook.
- `fake.ts` — the in-memory demo backend, `UATU_GITHUB_FAKE=1`.
- `gh-service.ts` — the real service: detection, event-driven refresh, writes with re-checks.
- `gh.ts` — the `gh api` transport: argv, stdin bodies, `--include`.
- `http.ts` — the `/api/github/*` handlers.
- `markdown.ts` — GitHub Markdown bodies.
- `ops/` — one pinned query and soft parser per call, and merge readiness.
- `present.ts` — how the browser words and formats pull request facts.
- `pull-request-store.ts` — the page's one summary and detail store.
- `readiness.ts` — merge readiness in words (browser).
- `remote.ts` — the base repository and branch facts.
- `service.ts` — the `GithubService` seam and the `UATU_GITHUB` off, read or full choice.

`tests/fixtures/github-fake.ts` is the transport-level fake over hand-written fixtures; `tests/fixtures/pull-request-remote.ts` is a local bare remote standing in for GitHub's Git side.
