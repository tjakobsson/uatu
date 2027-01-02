## Context

See `proposal.md` for motivation and scope. The behavior contract is in this change's `specs/`. This section records only the current state that shapes the approach.

- **No GitHub integration existed** when this change was proposed: nothing in `src/` called the GitHub API, used octokit, ran `gh pr`, fetched `refs/pull/*`, or parsed owner/repo from a remote. (The `gh api` backend now lives in `src/github/`; see the "As built" notes below.)
- **`gh` is already projected into sessions.** When a workspace is assigned a token with the `github-cli` capability, `src/hub/credential-context.ts` exposes `gh` on the session's tool path and `src/hub/provider-runtime.ts` writes a private `GH_CONFIG_DIR` and sets `GH_HOST` plus `GH_TOKEN` (or `GH_ENTERPRISE_TOKEN`). Ambient `GH_*`/`GITHUB_TOKEN` are stripped. Without an assignment, `GH_CONFIG_DIR` points at an empty directory. The environment is a session-start snapshot; disabling the token stops the session (`openspec/specs/hub-credentials/spec.md`). Outside a Hub (source runs), the user's own `gh` login applies.
- **Base selection has no override.** `resolveCompareBase()` in `src/document/git-base-ref.ts` tries `origin/HEAD`, `origin/main`, `origin/master`, `main`, `master`. `git-data.ts` (repository snapshots) and `diff.ts` (per-file diff, cached per repo and validated by HEAD) both call it. `CompareTarget` is `base | last-commit`.
- **Repository snapshots ride the `document` live topic.** `RepositorySnapshot` (closed schema in `api/openapi.yaml`) is republished by `src/server/repository-refresh.ts` when Git results change. Child routes under `/api/*` are internal and excluded from the public contract; the Hub proxy already enforces session authentication and the same-origin check on every proxied request (`src/hub/server.ts`).
- **Worktree creation happens in the Hub.** `src/hub/worktree-create.ts` supports `new-branch | existing-local | remote-tracking`, never forces, and `worktree-fetch.ts` fetches the default refspec with the parent's credentials. `CreateWorktreeRequest` is a public Hub operation.
- **`@pierre/diffs` 1.6.4 supports line annotations.** Verified in the installed package's type declarations (`dist/types.d.ts`, `dist/components/FileDiff.d.ts`, `dist/managers/InteractionManager.d.ts`):
  - `FileDiff` accepts `lineAnnotations: DiffLineAnnotation<T>[]`, where each annotation has `side: 'deletions' | 'additions'`, `lineNumber`, and typed `metadata`. `lineNumber: 0` places a file-level annotation above the first hunk.
  - `renderAnnotation(annotation, fileDiff) => HTMLElement` renders any DOM below the annotated line. `setLineAnnotations()` updates annotations without re-rendering the diff.
  - Interaction options include `enableGutterUtility` with `renderGutterUtility` and `onGutterUtilityClick(range: SelectedLineRange)` (a hover "+" button), and `enableLineSelection` with `onLineSelectionEnd(range)`. `SelectedLineRange` is `{ start, end, side?, endSide? }`.
  - The README lists a "flexible annotation framework for injecting comments". `src/preview/diff-view.ts` is still the only consumer, and it uses the vanilla `FileDiff` entry, so no React is needed.

## Goals / Non-Goals

**Goals:**

- One GitHub access path: the session child shells out to `gh`. Uatu holds no token and adds no dependency.
- Ship value in phases: read view, then PR base diffs, then any-PR worktrees, then comments, then reviews, then merge readiness. Each phase stands on its own.
- Never misplace a comment. When Uatu cannot prove that a displayed line is the line GitHub will record, it does not offer to comment there.
- No new browser connection, live topic, or polling loop, and no refresh timer. GitHub traffic is bounded, event-driven, and never triggered by file edits.

**Non-Goals:**

- Reactions, editing or deleting submitted comments, editing PR metadata (title, labels, assignees, reviewers), requesting reviewers, and closing or reopening PRs. Resolving and unresolving threads and editing pending comments are in scope (D18).
- Authoring suggested-change blocks. They render as code blocks.
- Merging of any kind (merge, squash, rebase, auto-merge, merge queues, admin bypass) and deleting branches on GitHub. Uatu shows merge readiness read-only and links to the pull request on GitHub (D11).
- Pushing to fork branches from a `pr/<number>` checkout, including "maintainers can modify".
- GitLab or other forges. The `src/github/` domain does not pretend to be forge-neutral.
- A Hub-level GitHub service. All GitHub access happens inside the workspace session that holds the credential.
- Notifications for PR activity.

## Decisions

### D1. Module placement: a `src/github/` domain folder plus region UI

`src/github/` holds the session child's GitHub domain:

- `remote.ts`: parses remotes and picks the GitHub repository (D3).
- `gh.ts`: the `gh` transport and error classification (D2).
- `queries.ts`: GraphQL documents and REST paths.
- `normalize.ts`: GitHub responses to wire DTOs.
- `service.ts`: per-session detection, caching, refresh and write actions.
- `anchoring.ts`: the commentability rule (D8).
- `client.ts`: the browser-side API wrapper built on `appUrl()`.

Wire types live in `src/shared/github-contract.ts` so the client and server share one definition. UI goes into the region that renders it, as the commit preview and Git Log already do. Two pieces are fixed by the specs whatever the surface decision:

- `src/preview/diff-review.ts`: annotations, composer and pending review indicator on top of `diff-view.ts`.
- `src/preview/review-dialogs.ts`: submit and discard confirmations.

The rest is **provisional until the UX review settles open questions Q1 and Q2**: the PR summary, open-PR list and PR view. If the pane-plus-preview option wins, they would be `src/sidebar/pull-request-pane.ts` and `src/preview/pull-request.ts`, with a new `PreviewMode` kind. A view mode or a workspace review mode would move them into `src/preview/` view-mode handling or a new `src/shell/` mode owner. Either way they read the same summary field and detail routes (D5), so the server side does not depend on the outcome.

Routes go into `buildRoutes` in `src/server/routes.ts` behind a `github` dependency, so `src/cli.ts` wires the real service and `tests/e2e/server.ts` wires one built on a fake transport. `CLAUDE.md`'s folder map and `ARCHITECTURE.md` gain a `github/` entry and a "Pull request review" section.

*Alternative:* a `src/server/github/` subfolder. Rejected because the domain spans server, shared and client code, as `chat/` does, and the folder map organizes by domain.

### D2. `gh api` is the only GitHub transport

The child runs only `gh api`: GraphQL through `gh api graphql`, REST where GraphQL has no equivalent. It never uses `gh pr …` porcelain, whose JSON fields and selection rules change between `gh` versions. `gh` is the authenticated transport: it resolves the token source (Hub projection, `GH_ENTERPRISE_TOKEN`, or a user login outside a Hub), the API endpoint for GitHub Enterprise hosts, proxies and certificates. Uatu never sees the token.

Invocation rules:

- `execFile` with an argv array, never a shell. Bounded timeout (15 s reads, 30 s writes), bounded output, cancellation on session stop.
- Every request names its host with `--hostname`.
- **All variables and write bodies go as JSON on stdin (`--input -`).** `gh api -F key=@value` reads a local file when a value starts with `@`, so a comment body of `@/etc/passwd` could otherwise publish a local file. `-F`/`-f` are never used for user-supplied text.
- `--include` is used where the classifier needs response status and rate-limit headers.
- Version floor: the Hub's existing `gh` 2.0 floor (`src/shared/provider-cli-version.ts`), raised only if a flag used here needs newer. The floor is checked once per session with `gh --version`.

The transport is an interface, `GitHubTransport.request({ host, method, path | graphql, variables, body }) → { status, headers, json }`, implemented by `gh.ts`. Tests substitute it (D15).

*As built (task 1.2):*

- `gh api` exits 1 for HTTP ≥ 400 and for any GraphQL `errors`, also a partial answer on HTTP 200, with the body on stdout. So stdout is parsed whatever the exit code, and only an empty stdout counts as a transport failure. That failure is classified from the exit code (4 means no login) and from stderr, which is never forwarded.
- `--include` is on every call, not only where needed.
- GraphQL runs with `--method POST`, so the method doesn't depend on `gh`'s defaults.
- REST sends `X-GitHub-Api-Version: 2026-03-10` on github.com and `*.ghe.com`. GitHub Enterprise Server keeps `gh`'s default (2022-11-28), because older servers refuse versions they don't know. The constant is `REST_API_VERSION` in `gh.ts`.
- Output is capped at 8 MB, and at most four `gh` processes run at once (`GH_PROCESS_CONCURRENCY`).
- The floor reuses `providerCliVersionSupported`, so it stays at 2.0. All the flags used (`--hostname`, `--include`, `--input -`, `--method`, `-H`) predate 2.0. That `gh api graphql --input -` works on 2.0 itself is unverified against a 2.0 binary.
- The transport returns GitHub's answer. Classification lives in `classify.ts` and `api.ts`, scoped per section and per action rather than one repository-wide status. A FORBIDDEN under the checks costs the checks (`omitted.unavailable`), and a refused write answers its own HTTP status. An unknown GraphQL field (`undefinedField`, for example on an older Enterprise Server) reads as `unavailable` with "open it on GitHub".

Error classification maps to the spec's statuses:

| Signal | Status |
| --- | --- |
| `gh` not found, or below the floor | `gh-missing` |
| 401, or `gh` reports no authentication for the host | `no-credential` |
| 403/404 on the repository, or SAML/SSO enforcement | `no-access` |
| 403/429 with `x-ratelimit-remaining: 0`, a GraphQL `RATE_LIMITED` error, or a secondary rate limit | `rate-limited`, with reset time from headers or `retry-after` |
| Network failures, timeouts, 5xx | `unavailable` |

The client receives only the status, plus GitHub's JSON `message` when there is one, length-bounded. Raw stderr goes to the child log, not to clients.

*Alternative:* `fetch` with `GH_TOKEN` read from the child's environment. Rejected: Uatu would then own token-source precedence, Enterprise API URLs, and a second credential path the Hub's revocation rules do not describe.

### D3. Repository resolution and GitHub host recognition

`remote.ts` parses `git remote -v` URLs (scp-like SSH, `ssh://`, `https://`, with or without `.git`) into host/owner/name. The base repository is chosen as follows:

1. A remote marked by `gh repo set-default` (`remote.<name>.gh-resolved` = `base`).
2. `upstream`.
3. `origin`.

That remote's name is kept: the fetch action (D7) and PR worktrees (D12) use it. `github.com` always counts as GitHub. Any other host counts only when `gh auth status --hostname <host>` succeeds, which covers GitHub Enterprise without a configured host list. With no GitHub remote, no `gh` process is started at all.

*As built (task 1.3):* `ghe.com` and `*.ghe.com` (GitHub Enterprise Cloud with data residency) count like github.com. So does the Hub's projected `GH_HOST`, without asking `gh`. `gh auth status` runs once per host per session. `ssh.github.com` (SSH over 443) reads as github.com. Owners and names are limited to `[A-Za-z0-9_.-]`, and anything else (local paths, deeper URL paths) is not GitHub.

### D4. Detecting the checked-out branch's PR

Inputs come from the repository snapshot the child already collects (branch, HEAD, detached flag) plus `git config branch.<name>.merge` and `branch.<name>.remote`:

1. Detached HEAD → `no-pull-request`.
2. Upstream merge ref `refs/pull/<n>/head` → PR `<n>` (fork checkouts created by D12, and by `gh pr checkout`).
3. Otherwise head name = upstream branch name, or the local name when there is no upstream. Head owner = the owner of the upstream remote's repository, or the base owner when there is no upstream. Query `repository.pullRequests(headRefName:, states: [OPEN, MERGED, CLOSED], orderBy: UPDATED_AT DESC, first: 10)` and keep those whose `headRepositoryOwner` matches. Prefer an OPEN one, else the most recently updated.

Detection reruns when branch, HEAD, or upstream configuration changes, and on explicit Refresh. Results are cached per repository root; manual refresh bypasses even a cached absence.

The session orders Git lookups separately from the GitHub request shared by tabs on the same checkout. A new context supersedes the older request: a late success or failure cannot update detection, the summary, or the comparison base. Files changed checks the file list and patches as well as both commits on refresh, since a previously unavailable file list may recover without a push.

The local directory is not the GitHub identity. When the resolved base remote changes, the session replaces its repository state. In-flight reads remain tied to the old cache and cannot populate the new one. Changing branches within a repository still shares its immutable comparison data.

*As built (task 2.1):* the branch facts come from three local Git calls per summary request (`config --get-regexp` for remotes, `gh-resolved` and the branch's upstream; `symbolic-ref`; `rev-parse HEAD`), not from the repository snapshot. Detection is one query keyed on `headRefName`, followed by the summary query by number. An upstream of `refs/pull/<n>/head` skips the search.

### D5. Data contract: a summary on the snapshot, detail on demand

**Summary.** `RepositorySnapshot` gains an optional `github` field (the type lives in `src/shared/github-contract.ts`):

- `status`: one of the spec's eight values.
- Repository identity: `host`, `owner`, `name`.
- `viewer` login and `checkedAt`.
- `stale`, and `retryAt` while rate-limited.
- `pullRequest` (absent unless `ready`): number, title, URL, state, isDraft, author, base and head ref names, `baseRefOid`, `headRefOid`, isCrossRepository, reviewDecision, checks rollup `{ state, passed, failed, pending, failing: string[≤10] }`, requested reviewers (≤20), mergeable, mergeStateStatus, updatedAt.
- `local`: `{ headMatches, baseCommitPresent, baseRefPresent }`, computed by the child with Git, not by GitHub.

The field stays well under 8 KB. It is absent for non-Git repositories.

**Detail.** Fetched on demand through internal child routes (all with `repository=<id>`; writes also carry `number`):

| Route | Purpose |
| --- | --- |
| `GET /api/github/pull-request?number=` | Body and timeline (≤100 items), reviews, threads (≤100, ≤50 comments each), viewer's pending review, permissions, merge readiness (D11). Markdown pre-rendered (D13). |
| `GET /api/github/pull-requests` | Open PR list (≤100), cached 30 s, with the viewer's pending comment count per PR. |
| `GET /api/github/pull-request/files?number=` | Changed paths, used for the anchoring check and file markers. |
| `POST /api/github/refresh` | Manual refresh. |
| `POST /api/github/fetch-refs` | D7: the explicit, narrow fetch of a pull request's head into `refs/uatu/pull/<n>/head`. Answers `{ headOid }` or a classified failure. |
| `GET /api/github/pull-request/file?number=&path=&rev=head\|base&view=rendered\|source` | D17: the file view's payload, a rendered document (`id = pr:<n>@<oid>:<path>`) plus `revision: { number, rev, oid, blobBase }`, `bytes` and `lfsPointer`. 409 `{ state: "not-fetched" }`, 404 outside the tree, 415 binary, 413 over 1 MB. |
| `GET /api/github/pull-request/tree?number=` | D17: `{ headOid, paths[], truncated }` for All files, exposure-filtered, at most 50,000 paths. |
| `GET /api/github/pr-blob/<repoKey>/<n>/<oid>/<path…>` | D17: raw bytes for a rendered file's images and assets. Path-based, so the preview's `<base href>` resolves relative URLs with no HTML rewriting. |
| `POST /api/github/comments` | Conversation comment. |
| `POST /api/github/review/threads` | New inline comment. |
| `POST /api/github/review/threads/:threadId/replies` | Thread reply. |
| `POST /api/github/review/threads/:threadId/resolution` | Resolve or reopen a thread. |
| `DELETE /api/github/review/comments/:commentId` | Delete a pending comment. |
| `POST /api/github/review/submit` | Submit the pending review. |
| `PATCH /api/github/review/comments/:commentId` | Edit a pending comment. |
| `DELETE /api/github/review` | Discard the pending review. |

The client re-reads detail when the summary's `updatedAt`, `headRefOid` or review decision changes, after its own writes, and on the refresh events in D6. There is no merge route. These routes fall under the existing `workspace-api` and `direct-child-api` exclusions, so no OpenAPI operations are added. The `RepositorySnapshot` change is a public payload change (D16).

*Alternative:* a new `github` live topic. Rejected for this change: it means a Hub revision, broker wiring and replay semantics for data that changes about once a minute, while the summary fits the existing repository update.

*Decision (task 2.3):* the summary stays on demand, read from the internal `GET /api/github/summary`; `RepositorySnapshot` gains no `github` field and `WORKSPACE_API_REVISION` is unchanged. Every client already asks on the D6 events, the service answers repeats within 5 s from memory, and no other reader needs the summary in the snapshot, so carrying it would only change the public contract and repository-refresh's publish path. The cost: a second tab sees a new review decision on its own next trigger, not at once. The `github-pull-requests` requirement now says so ("Clients read the summary from the session on demand").

Detail starts with two parallel GraphQL reads:

- Conversation, with the summary fields and merge readiness.
- Threads, with the viewer's pending review.

Changed files come from REST `pulls/{n}/files`: patches only, at most 3,000 files and 4 MB of patches, cached per pull request, head commit, base commit and base branch. GitHub does not pin these pages to a comparison. After the last page, one GraphQL read checks both commits and the base branch again. A mismatch discards the read with 409, including when validating a new inline comment. An unavailable check leaves the files unavailable and uncached.

The browser allows time for the parallel queries, up to 30 sequential pages, the final check and local work. This applies to initial and post-write detail requests and to file and tree reads that can load detail on a cold session. The transport still limits each read to 15 s.

`PullRequestFile` now carries GitHub's `patch` (with file headers) or, from the fake, both sides. Files changed renders whichever it gets, and a file with neither says GitHub sends no diff for it.

These detail and summary fields are optional:

- `ReviewThread.subjectType: "FILE"`
- an optional merge `method`
- `PullRequestFile.previousPath`
- `PullRequestDetail.omitted`: timeline entries left out or skipped, truncated threads or files, and sections GitHub refused
- `PullRequestList.totalCount`
- `GithubSummary.readOnly`

`BUNDLED_WEB_REVISION` is unchanged: nothing existing was reshaped.

### D6. Refresh policy

Refresh is event-driven; there is no timer (owner decision). A timer spends the user's shared GitHub budget (5,000 points an hour across every token and agent of that user) on workspaces nobody is looking at, and the events below cover what a reviewer sees.

- **Triggers:** branch, HEAD or upstream change seen in a Git collection (detection plus summary); a pull request view opening (summary plus that PR's detail); the user returning to the page, on window `focus` or `visibilitychange` to visible (summary plus the pull requests on screen), at most once per 15 s however often focus moves; after each of the user's own writes (the write answers the PR's fresh detail); manual refresh and Retry (bypass rate-limit waits once).
- **Never** from file-content events or from time passing alone. The file observer has no path to the GitHub service, and a unit test asserts that edits cause no transport call.
- **Back-off:** exponential on `unavailable`, capped at 10 minutes; a full stop until `retryAt` on `rate-limited`. One in-flight request per repository; triggers coalesce.
- **Retry feedback:** Retry says `Retrying…` (also to assistive technology) while it runs, then either the fresh data with its new time or the same refusal with the time of this retry, so a repeated failure reads as a new answer.
- **Publishing:** a summary change is answered to the client that asked (D5's decision: no snapshot field). If the PR association or base changed, it requests a Git re-collection, because changed files depend on the base (D7).
- **Cost:** GraphQL has no conditional requests. The summary query costs about 1 point, so cost follows user activity (opening views, switching back to the window), not wall-clock time. What is lost: checks turning green while the window stays unfocused show only when the user comes back or refreshes.

*As built (task 2.2, server side):* the browser already raises the triggers (`pull-request-store.ts`). The service starts nothing on its own:

- One in-flight summary per repository is shared by every request.
- A summary younger than 5 s for the same branch facts is answered from memory, which covers several tabs and focus bursts.
- `unavailable` backs off from 15 s, doubling up to 10 min.
- A rate limit stops every request to that host until its reset time, held per host.
- A manual refresh asks GitHub anyway, and the reads in the 15 s after it go through, so Retry also refreshes the open view.
- While rate-limited or unavailable, the last detail and list are answered as they were.
- The open-PR list is cached 30 s.

**Kill switch.** One setting, `UATU_GITHUB = off | read | full`, read once at session start. Unset means `read` until the manual acceptance (task 8.2) passes, so sending comments and reviews is opt-in with `UATU_GITHUB=full`; an unknown value means `off`. With `off`, `GET /api/github/availability` and `/summary`, which a page asks on its own, answer `{ enabled: false }` (a 404 there would be a console error on every load) and every other `/api/github/*` route answers 404. `read` refuses every write with 403 and marks summaries `readOnly`, and sending says to start the session with `UATU_GITHUB=full`. `UATU_GITHUB_FAKE=1` selects the fake unless the setting is `off`; the fake has no read-only mode, so the demo (`bun run dev --github-fake`, the demo and UX-loop scripts) keeps its writes. The e2e harness builds the real service with `mode: "full"` explicitly.

**Settings: the environment variable only.** `UATU_GITHUB` is the one setting: no `.uatu.json` key and no Hub Settings control. Set on the Hub, it applies to every workspace. YAGNI: revisit when a user needs per-workspace control.

### D7. PR base override for `base` comparisons

`resolveCompareBase(repoRoot, override?)` accepts `{ remote, baseRefName, baseRefOid }` from the GitHub service's synchronous cache:

1. If `baseRefOid` exists locally (`git cat-file -e`): merge base = `merge-base(baseRefOid, HEAD)`, `exact: true`. This is the comparison GitHub's Files changed view shows.
2. Otherwise, if `<remote>/<baseRefName>` exists: merge base from it, `exact: false` (the UI says "may be out of date").
3. Otherwise: default resolution, with `pullRequestBaseMissing: true`.

`CompareBaseMode` gains `pull-request`, and `CompareBase` carries `pullRequest: { number, exact }`. The anchor stays `<remote>/<baseRefName>`, so "Since base" labels are unchanged. `diff.ts`'s per-repo context cache adds the override identity (number + `baseRefOid`) to its HEAD key, so a new PR base invalidates it.

**Fetch pull request refs** is an explicit child action, the only Git mutation the child makes. Narrowed for the file view (D17), it fetches the pull request's head into a private ref:

```
git -c fetch.fsckObjects=true fetch --no-tags <remote> +refs/pull/<n>/head:refs/uatu/pull/<n>/head
```

`refs/pull/<n>/head` lives in the base repository, so forks work the same way. The base branch (`+refs/heads/<base>:refs/remotes/<remote>/<base>`) is fetched only when a comparison or the file view's base revision needs a base commit that isn't local. A shallow repository fetches with `--depth=1`. The fetch runs with the session's Git credentials and `GIT_TERMINAL_PROMPT=0`, never touches the working tree, the index, local branches or remote-tracking refs other than the base's, and never runs automatically.

`refs/uatu/*` sits outside every refspec, so `fetch --prune` leaves it alone. The namespace is the owner's choice (Q4 of the file view design): the refs show in `git log --all` and to agents in the terminal, and are shared by linked worktrees, and Uatu keeps at most 20 per repository. Pruning runs at each successful fetch: merged or closed pull requests' refs are deleted, then the oldest by their head commit's committer date until at most 20 remain. The earlier note that fetch-refs could be dropped unless D8 returned no longer applies: the file view needs it.

*Alternative:* fetch automatically when the base is missing. Rejected: the child otherwise only observes repositories, and silent network fetches with credentials should be a user decision.

*As built (tasks 3.1–3.3, 9.4):*

- The override lives in `src/document/pull-request-base.ts`, a per-root registry the real service sets from each summary, so nothing on the file-observation path imports `src/github/`. It records `{ number, remote, baseRefName, baseRefOid, branch }` and applies only while that branch is checked out, so switching away falls back at once. Only an **open** pull request supplies a base; a merged or closed one detected for the branch doesn't.
- `CompareBase.pullRequest` is `{ number, ref, state: "exact" | "stale" | "missing" }` rather than `{ number, exact }` plus `pullRequestBaseMissing`. `mode` is `pull-request` for `exact` and `stale`; `missing` keeps the default resolution's mode. `RepositorySnapshot.base` is an open object in `api/openapi.yaml`, so no revision changed.
- A new association or base, and every successful fetch, notify the session, which collects Git data again without reclassifying documents (`requestRepositoryCollection`). `diff.ts`'s base cache keys on the override identity plus a fetch counter.
- The fetch is `git -c fetch.fsckObjects=true fetch --no-tags --no-write-fetch-head --no-recurse-submodules --refmap= [--depth=1] -- <remote> <refspecs>` (`src/document/pull-request-refs.ts`). `--no-write-fetch-head` keeps `FETCH_HEAD` untouched, and `--refmap=` stops Git's opportunistic remote-tracking updates from configured refspecs. Only what isn't local is fetched: the head when its commit is missing, and the base branch when GitHub's base commit is missing. One action serves the file view, All files, Change Overview and the document Diff. It runs in the session's environment with `GIT_TERMINAL_PROMPT=0`, `GCM_INTERACTIVE=never`, and `ssh -o BatchMode=yes` unless an SSH command is projected; it stops after 120 s.
- The explicit fetch allows for the 120 s Git timeout, a detail read before fetching and another if the head moved, local checks and delivery. The deadlines live in `src/shared/github-limits.ts`.
- Failures share `src/shared/git-fetch-failure.ts` with the Hub's worktree fetches: a missing `refs/pull/<n>/head` (404), no Git credential (403; the card says it can't fetch and why, Q2), unreachable (502), too slow (504). Git's text never leaves the child.
- Pruning runs after each successful fetch: refs of pull requests the service has read as merged or closed go first, then the oldest by their head commit's committer date, never the one just fetched. "When the reviewer leaves it" became "at the next fetch": there is no leave-the-view request to hang it on.

### D17. The pull request file view

A changed file opens at the pull request's head in the document preview's own Rendered / Source / Diff chooser (`?pr=<n>&path=<path>[&rev=base]`), as a third state of the `pull-request` preview mode. Diff is Files changed limited to that file (`mountFilesChanged(…, { only })`), so threads, the composer and the pending review are the same; Rendered and Source show a threads bar with Show in Diff, and Source marks thread lines (exact: a current RIGHT-side thread's line is a head line), and the reviewer's pending comments that start a thread the same way; a marked line opens its thread in Diff from a click or the keyboard. On Base nothing is marked and the bar names the threads as the head's. On touch the bar folds to one row (the chooser, the threads' count, File details, and a Base badge in the count's place, one tap back to the head, while the base is shown) so the file starts high; so does a desktop preview narrower than 760px (Chat open beside it). A wide desktop shows the bar whole but keeps the layout chooser (Single / Side by side / Stacked, rarely wanted here) behind File details too. On desktop the header has one arrangement on every tab and mode: the title on its own line, then a controls row with the tabs at its start and, from its end, ↗, the review button, Jump to file or ‹ n of m ›, then Copy and Outline, so what comes and goes never moves the rest. In the file view's Diff on a desktop, Unified / Split joins the one file's header instead of taking a row, so the code starts high. Commenting stays in Diff (D8 is unchanged). Files changed has no per-file Rendered switch: Mermaid, the outline, Find, split layout and the `<base href>` are built for one mounted preview, so each header gets View file instead.

- **Contents come from Git**, not the contents API: exact bytes at `headRefOid`, offline after one fetch, no API budget, any size within uatu's caps, forks through `refs/pull/<n>/head`. The seam (`GithubService.fetchPullRequestHead`, `pullRequestBlob`, `pullRequestTree`) answers bytes; the real service reads them with `git cat-file --batch` and `git ls-tree -r -z -l` on the local head (no checkout, filters or textconv), `cat-file -e <oid>^{commit}` deciding present or not fetched. The in-memory fake answers a changed file's `new` / `old` text and the seed's `headTree`.
- **One render pipeline.** `renderDocument` splits into a pure `renderDocumentSource({ id, name, relativePath, kind, source }, view)` and its filesystem wrapper; the file route feeds it blob text (classified with `classifyBytes`, the in-memory `sniffBinary`), so sanitizing, highlighting and titles are the document preview's. Only the workspace can mint a rendered HTML frame. HTML from a pull request is source-only, with Diff for changed files. Payloads are cached per (repository, pull request, side, commit, path, view). Base reads use `previousPath` for a rename; navigation keeps the head path.
- **The blob route** serves only the pull request's current head or base commit for a known repository key (a short hash of the repository id), with `nosniff`, `Content-Security-Policy: sandbox; default-src 'none'`, an immutable private cache lifetime and never `text/html`; the exposure deny list applies. A rendered link that resolves under it opens that path's file view (`src/preview/anchors.ts`).
- **The mount** takes a context (`MountContext`): a pull request file skips the workspace's image revisions and selection guard; the view guards its own loads. The view chooser, layout and Wrap reach the file view through a small host registry (`src/preview/view-host.ts`).
- **All files** lists the head's tree in the Files pane's PR scope with only the exposure deny list applied.
- **The branch's own pull request** compares the file's text with the checkout's through the same source renderer: equal text says `Same as your checkout` with Open in workspace; otherwise `local edits` (HEAD at the PR head) or `checkout at <sha>`. Comparing the file rather than requiring `HEAD == headRefOid` and a clean file lets an unchanged file read as the same even when commits differ; the PR head stays on screen either way.

Owner decisions on the design's questions:

- **Q1, consent:** a card per pull request before fetching (`Get #639's files`, naming the private ref and that the checkout is untouched), with Review the diff instead and Open on GitHub ↗. A per-workspace "fetch when I open a file" setting may come later. The fake shows the card through its `head-not-fetched` scenario; Fetch succeeds at once.
- **Q2, private repositories without a Git credential:** the card says it couldn't fetch and offers Open on GitHub ↗; no contents-API fallback, so there is one content path.
- **Q3, default mode for PR-scope rows:** the shared view preference (`appState.viewMode`), not always Diff. A reviewer reading documents stays in Rendered from file to file, Diff is one segment away, and it matches how documents open; View file from Files changed opens Rendered for documents (Source otherwise) when the preference was Diff, since it asks to leave the diff.
- **Q4, `refs/uatu/pull/*`:** accepted, at most 20 per repository (D7).
- **Q5, ignore rules for All files:** only the exposure deny list (VCS metadata, OS litter), not `.uatu.json` ignore rules: those describe the working tree and what the checkout exposes, while the PR's tree is what GitHub already shows every reviewer, and hiding part of it would hide what is being merged.

**Phasing.** Phase 1 (the file view on the fake) and phase 3 (All files and the base revision) are built against the fake; phase 4's Source markers and Rendered block markers are built (below); replies from a marker popover are not: the marker opens the thread in Diff, where replies are written. Phase 2 is built: the Git reader (`src/document/git-objects.ts`) and the narrow fetch with pruning and the shallow rule (`src/document/pull-request-refs.ts`) behind the real service, tested against temporary repositories and a bare remote holding `refs/pull/<n>/head` (D15).

*As built (phase 4, task 9.7):* the file route renders Markdown and AsciiDoc with `sourceLines`. Markdown runs micromark's own parse with a marker comment, carrying a per-render nonce, before each top-level block; the comment becomes `data-source-line` on the next element before the sanitizer runs, after every author-written `data-source-line` is removed. The sanitizer passes the attribute as digits only and drops every comment. AsciiDoc loads with `sourcemap: true` and gives section and leaf blocks a nonce role, which becomes `data-source-line` after sanitizing; any other role of that shape is removed in every render. The browser marks the last block starting at or before a current RIGHT-side thread's line (`blockHoldingLine`) with a bar and a 💬 button in a zero-height anchor before it (no text, so Find and the outline are unchanged), which opens the thread in Diff. Code blocks keep their highlighting, and a Mermaid diagram keeps its block's line. Documents outside the file view render without `sourceLines`, byte for byte as before. Limits: Markdown marks top-level blocks only (a thread inside a long list marks the list), and a line between blocks marks the block above it.

*As built (phase 2, task 9.4):*

- `cat-file --batch-check` reads a blob's type and size before `cat-file --batch` reads its bytes, so a blob over the service's 20 MB read cap is never loaded. The file route still renders at most 1 MB. A path containing a newline can't be named on `cat-file`'s line protocol and reads as missing.
- The seam gained `pullRequestCommits`, answered from the service's memory of the last summary or detail. The blob route uses it, so a rendered file's images don't each re-read the pull request from GitHub. It also gained an optional `reviewContext` (D8) and a `too-large` blob answer.
- A head is read wherever it is local: the checkout's own branch (the branch's own pull request needs no fetch, and Fetch is then a no-op) or the private ref.
- An LFS pointer (`parseLfsPointer`: the spec's version line, `oid sha256:`, `size`, under 1 KB) renders as text whatever its extension, with "Stored in Git LFS". The blob route answers 415 for one, so it never shows as a broken image.
- The new-commits notice was already built. With a moving head, the server now reads a new head as not fetched until Fetch (`pull-request-git.integration.test.ts`).

### D8. Anchoring rule: comment only on a provably identical diff

The Diff view for file F in repository R is **PR-exact** when all of these hold:

- R has a `ready` PR.
- Compare target is `base`, and the base is `exact` (D7 case 1).
- Local HEAD equals `headRefOid`.
- F has no staged, unstaged or untracked changes.
- F is in the PR's changed files.

Under those conditions the displayed hunks are GitHub's hunks for F: right-side numbers are the head blob's lines, left-side numbers the merge-base blob's lines. `GET /api/document/diff` gains `review: { exact: true, number, headOid } | { exact: false, reason }` computed by `anchoring.ts`, so the client never decides this alone.

- **When exact:** threads with a current `line` are placed with Pierre annotations, and the gutter "+" and line selection open a composer.
- **When not exact:** the reason is shown (`local-changes`, `head-mismatch`, `base-inexact`, `last-commit`, `not-in-pr`, `lightweight-render`), threads are listed above the diff with path and original line, and no composer is offered.
- **Outdated threads** (`line == null` or `isOutdated`) are always listed, never placed.

The write route re-checks the same conditions at request time, using the client's `headOid`, so a stale page cannot post. Pierre `additions`/context map to GitHub `RIGHT` with new-file numbers; `deletions` map to `LEFT` with old-file numbers. A range must stay on one side.

*Alternative:* translate line numbers through local edits with a diff-of-diffs. Rejected: it fails silently in exactly the cases that matter, and the spec forbids silent misanchoring.

*As built (tasks 5.2, 5.3):*

- `src/github/anchoring.ts` decides from the checkout (`documentDiffAnchor` in `diff.ts`: repository, path, the resolved base, HEAD, `git status` for the file) and the service's memory (`reviewContext`: the summary's pull request, its head, and the changed paths cached at that head). A diff request never asks GitHub. Reasons are checked in this order: `not-in-pr`, `last-commit`, `base-inexact` (with `baseState`), `head-mismatch`, `local-changes`, then `files-unknown` while the changed files aren't read yet. `lightweight-render` is the browser's, since only it knows the render tier.
- When exact, the document Diff mounts that file's Files changed (`mountFilesChanged(…, { only, fromCheckout })`) instead of the local Pierre render. Exactness means the hunks are GitHub's, so this reuses the one implementation of threads, composers, drafts and the pending review. Otherwise the local diff stays, under a note giving the reason and listing the file's threads read-only (outdated marked), each opening in Files changed, with Fetch for `base-inexact` and `head-mismatch`. `not-in-pr` shows nothing.
- `fromCheckout: true` on `POST /api/github/review/threads` makes the write re-run the rule against the checkout and the head GitHub names now (409, draft kept). Requests without it, from Files changed, keep D8's scope.
- The fake has no `reviewContext`, so the demo's document Diff is unchanged.
- D10's spike (task 5.1) is unchanged: the per-document Diff places threads only through Files changed's existing annotations.

**Scope (owner decision):** D8 governs the per-document Diff view, which shows the local checkout. Files changed in the pull request view renders GitHub's own diff of the PR (the base and head contents GitHub serves), so it is PR-exact by construction for any PR, checked out or not, including one viewed with View here. Inline comments and replies are offered there for every open PR. The write route checks such a request against the PR head, the PR's changed paths and the pending review's commit only; the local-HEAD and clean-file checks apply to requests from the per-document Diff view.

### D9. Pending review on GitHub, through GraphQL

The pending review is GitHub's own object, not a Uatu draft store. Drafts then survive reloads and devices, show on github.com, and need no new persistence.

- **Read:** `pullRequest.reviews(states: PENDING, first: 1)` returns only the viewer's pending review (id, `commit.oid`, comments).
- **First comment:** `addPullRequestReview(pullRequestId, commitOID: headOid)` without `event` creates the pending review. Then `addPullRequestReviewThread(pullRequestReviewId, path, line, side, startLine?, startSide?, body)`.
- **Reply:** `addPullRequestReviewThreadReply(pullRequestReviewThreadId, pullRequestReviewId, body)`.
- **Delete pending comment:** `deletePullRequestReviewComment`.
- **Submit:** `submitPullRequestReview(pullRequestReviewId, event, body)` publishes an existing review at its own commit. Without a pending review the client names the head it showed. The server checks that commit against GitHub and refuses a mismatch with 409 `head-changed`; `addPullRequestReview(commitOID, event, body)` pins the verdict to the reviewed commit even if the head moves after the check.
- **Discard:** `deletePullRequestReview`.
- **Conversation comment:** `addComment(subjectId: pullRequestId, body)`. It is immediate and never part of the review, as on GitHub.

Rules:

- New inline threads require the pending review's `commit.oid` to equal the current head. A pending review started on an older commit must be submitted or discarded first; replies are still allowed. GitHub's exact anchoring of new threads in an older-commit review is not something Uatu should depend on.
- Own PR: Approve and Request changes are disabled when `viewer.login == author.login` (GitHub refuses them anyway).
- Summary: GitHub requires a body for Request changes, and for Comment unless the review carries line comments; Approve needs none. The review dialog, its field's `(required)` / `(optional)` guidance and placeholder, and the fake enforce that one rule.
- Body limit: 65,536 characters, checked before calling GitHub.
- Every comment and review mutation includes `expectedRepository` (host, owner, name) from the displayed pull request. The child resolves the checkout independently and refuses a mismatch with 409 `repository-changed` before querying the write subject. Drafts are scoped to that identity as well as the checkout and PR number.
- Concurrency: one write at a time per PR in the child. Overlapping submits answer 409.
- A confirmed mutation releases the write lock before refreshing. The browser orders those refreshes with its other detail reads, so a late reply cannot erase newer pending comments even when neither commit changed.
- The browser's write deadline covers the precondition and up to two mutations (a pending review and its first comment). A new inline thread also allows for paginated path validation. After GitHub accepts a change, the session returns `{ written: true }` without waiting for any subsequent read. The browser fetches fresh detail under a separate deadline. Failure of that read clears the submitted draft and lets the reviewer retry the read, not the mutation. An interrupted group of draft additions leaves the unsent drafts intact.
- **Submit and Discard act on what the reviewer saw (owner decision, "Server checks what you saw").** The review dialog and the review bar send the pending review they showed: its id and its comments' ids, or `null` for none (`ShownPendingReview`, required on both routes). The write re-reads the pending review in its precondition query anyway; if the id or the comment set differs it refuses with 409 `pending-changed` before any mutation, and the dialog offers Reload. This, not the dialog's own re-read, is the guarantee: a list shown from a cached or partial detail, or Submit enabled while a re-read is in flight, can no longer publish or delete comments the reviewer didn't see. The dialog still re-reads when sending resumes, so it usually shows the current list. GitHub lists at most 100 of a review's comments and reports their total: when the total exceeds the ids listed, the set can't be checked, so Submit and Discard refuse with 409 "This pending review has more comments than uatu can check (over 100). Finish it on GitHub." (`checkPendingReview` answers `unverifiable`).

### D18. Resolving threads and editing pending comments

Both stay, tested by the project owner through the UX loops; they were non-goals in the first draft.

- **Resolve / Unresolve:** `resolveReviewThread` / `unresolveReviewThread` on a review thread in Files changed. It applies at once, outside the pending review. A resolved thread folds unless it holds the viewer's pending reply or unsent text, and offers `Undo` for a few seconds. On touch, where no tooltip says it applies now, the button carries a small `Applies now` under its verb and sits on the `Reply…` row, so a thread card spends no row on it.
- **Editing a pending comment or reply:** `updatePullRequestReviewComment` on the viewer's pending review only, in Files changed and in Finish review. Submitted comments stay read-only (a non-goal).
- **Restoring edits:** a missing comment proves deletion only after a complete pending-review read. The session distinguishes a failed threads query and incomplete pending comment pages from a successful empty review. Neither failure clears a saved edit.

### D19. Pull requests under each repository group

In a Hub, the switcher lists pull requests under each repository's Checkouts group, so a user can find any checked-out repository's pull requests from any workspace. Outside a Hub there is one repository and the Pull requests section stays.

- **Source:** the current repository's list stays the in-session store. Another repository's list is read from a running checkout of it, through the Hub's proxy at `/s/<id>/api/github/pull-requests` (`hubWorkspaceAppUrl`), with that checkout's own GitHub credential. The checkout is the main one while it runs, else the first running one in the group's order (`repositoryPullRequests` in `checkout-model.ts`). Without a `repository` parameter the session answers for its default repository, waiting at most 10 s for a just-started session's first repository look. The Hub makes no GitHub call, as D12 requires.
- **Nothing running:** the group says so and offers to start the main checkout (else the first available one) without leaving the page; once the Hub reports it running, the list is read.
- **Collapsed and lazy:** every list starts collapsed on each opening and is read on its first expansion in that opening; expansion lasts while the switcher stays open. The current repository's count shows at once, since the session reads it anyway. The pull request pane's search entry point opens the switcher with the current group expanded.
- **One filter:** the state filter applies to every group, so it moved into Checkouts' heading (`PRs Open ▾`, named `Pull request filter`), with the multi-repository session's repository control.
- **Search** filters only lists already read (another repository's: read this opening, as below), expanded or not, and never reads a list: typing would otherwise start a GitHub call per repository per keystroke. A repository whose name matches keeps its expander.
- **Choosing** another repository's pull request offers `View in <repo>` (its running checkout at `?pr=<n>`) and `Check out as a worktree…` (its folder line and name say `in <repo>`), the existing pull request checkout from that repository's main checkout, with the remote and facts its list returned. The remote is the one its list named when the pull request was chosen (a list that names none means `origin`, as the contract defines; the real service and the fake always name it), captured with the chosen pull request and kept on the creation for Retry (the failed row's and the choice's Retry alike, even when the pull request is chosen again from a list read since), so a source that stops or changes before Create still fetches from it. It is the same choice in that repository whatever is pending there (owner-approved): a pending review there makes no shortcut to View; View, the default card, says how many comments are pending.
- **Markup:** the expander is an option with `aria-expanded` in the Checkouts listbox, its rows and actions options in a `group`, and notes `role="none"`, so the listbox keeps one keyboard model and stays valid ARIA.
- **Any workspace:** groups appear in every Hub workspace, whatever its own repository, unless its session said GitHub is off (the Hub sets that for every session alike). A session with no Git repository asks no summary, so it says so through `GET /api/github/availability` (`{ enabled: false }` when off, as the summary answers), which the store asks once. A workspace in no repository family (a plain folder, or a folder inside a repository registered on its own, whose session still reads that repository's pull requests) has no group of its own: its session's own list keeps the Pull requests section beside the groups. When that list has nothing to filter (its checkout stopped, or no GitHub credential), the state filter the groups share moves to Checkouts' heading rather than leaving with the list.
- **Fresh answers only (owner decision, after five review rounds of cache bugs):** another repository's list shows only what its running checkout answered during this switcher opening, through the group's current source. Nothing is kept across openings, or across a source change, stop or restart (the main checkout stops and a worktree runs; none runs and Start starts one; the main checkout runs again after a read through a worktree): the list is read again through the new source, the one View goes to, and an answer from an earlier opening or an earlier source is dropped (each read replaces the group's entry, so a late answer finds its entry gone). Any answer but a fresh list lists no rows, no checkout row labels and no search matches from it, only the reason: no answer, a timeout or a 5xx says GitHub's words with Retry; a list the checkout marks `stale` (rate-limited or cut off from GitHub, `PullRequestList.stale`) counts as a failure and says `Rate-limited · as of <time>` or `GitHub unreachable · as of <time>` with Retry; a credential refusal (401, `no-credential`) shows Connect in Settings; an access refusal (403: forbidden, or single sign-on not authorized) or a repository GitHub no longer shows says GitHub's words with Retry; nothing running offers Start. Retry replaces any read under way, posts that checkout's manual refresh (`/s/<id>/api/github/refresh`, which without a `repository` refreshes the session's default repository), then reads the list, so it reaches GitHub past the checkout's list cache and rate-limit gate. A Hub list's source has no session generation, so a stop and restart that both land between two Hub list updates read as the same source. The current repository's own list (the in-session store) keeps its stale-with-Retry behaviour: a passing failure (no answer, 429, 5xx: `listReadKeepsList`) keeps it, a refusal drops it. The session's list cache forgets a list after a refusal, so a later outage refuses rather than answering it as stale. An open choice reads the group's facts from the Hub's latest list, not as the lists last drew them: View goes to the checkout running now, and with none running the choice gives way to the lists, where the group offers Start.
- **One repository per Hub session:** a Hub session serves one folder, so its session has at most one Git repository (one per watched root): the multi-repository selector placed in Checkouts' heading never shows in a Hub, and a group never shows another repository's list than its own.
- **Viewing's Back (owner decision, "Simplify now"):** the Viewing strip's `← Back` returns to where the reader was when they chose View here. That location lives in page memory only (`shell/url.ts`): View here sets it unless a pull request is already viewed (then it is kept), and `← Back` or opening the branch's own pull request clears it. With none known (a direct URL, a reload, or browser Back to the viewed pull request after `← Back`) it falls back to the branch's own pull request, else the default document. Browser history carries no viewing ids: an earlier version tagged each viewing's history entries so `← Back` survived Back/Forward, and each fix to it found another entry path (in-page links, a second View here) that lost it. The simple rule trades that case for code with no history coupling.
- **View brings Preview forward:** View in another repository's checkout leaves a one-shot record of the URL it opens (sessionStorage, `shell/view-intent.ts`); that page takes it at boot and, on touch, brings its Preview tab forward over its saved tab.

### D10. Inline UI on `@pierre/diffs`

`diff-view.ts` gains optional `review` options. When present, it passes `lineAnnotations` and `renderAnnotation` (threads and pending comments, rendered by `diff-review.ts`), and turns on `enableGutterUtility`/`onGutterUtilityClick` plus `enableLineSelection`/`onLineSelectionEnd` to open the composer, which is itself an annotation at the range's end line. Annotation updates use `setLineAnnotations()`, so posting a comment does not re-render or lose scroll.

Pierre still loads lazily and only for Diff, so the existing "Rendered/Source never load Pierre" requirement holds. The lightweight tier (oversized diffs) has no Pierre and therefore no inline UI; it falls back to the thread list (D8 reason `lightweight-render`). The `pierre-plaintext` tier keeps annotations.

*Fallback if annotations misbehave in practice* (for example with Split layout or wrapping): use the same thread list plus a line-number picker in the composer. This keeps the D8 rule and the wire contract unchanged and only degrades placement. Task 5.1 starts with a spike that confirms annotations, gutter utility and selection in Unified and Split, with wrap on and off, before the composer is built.

*Outcome (task 5.1):* the composer was built on annotations first (Files changed, `renderReviewDiff` in `diff-view.ts`), with the line picker in every composer kept as well. A throwaway Playwright check (stage D, removed after the run) opened #639's Files changed on the fake in each of Unified / Split × Wrap off / on (Pierre's `data-overflow` `scroll` / `wrap`): the current thread's annotation was visible on its line and a line-number button opened the composer on that line, in all four. Range selection by drag was not part of that check; ranges are picked in the composer's line picker. The fallback is not needed.

*Addendum (real-GitHub acceptance, task 28):* annotations go with GitHub's patch too. The patch path (every real pull request's files; the fake sends both sides) rendered without `lineAnnotations`, so threads appeared only after a later `setAnnotations`, and a thread link found no card and stopped at the file's top. Files changed also rendered every diff at once in one task and re-rendered every file's annotations on each re-read: #659 (252 files) blocked the page for about 17 seconds. Diffs now render as they near the viewport (an `IntersectionObserver` on the preview's scroller, one diff per task, a placeholder sized from the patch's rows, `content-visibility: auto` on each file so off-screen files cost no style or layout), with bounded background rendering after them; diffs over 400 rows render as plain text and diffs over 1,200 rows wait for `Load diff`, as GitHub's large diffs do; each file's annotations are rebuilt only when a key of what its cards show changes. A reveal renders its file first and holds the target in place (re-aligning on every resize of the files and on any scroll not begun by the reader) until the reader takes over or the page settles. Pierre's own virtualizer and worker-pool highlighting were not needed for this size and were left out. ⌘F still finds text in every file's diff (owner decision, task 28.8): a file not rendered yet stands in for find with its patch's lines, which count in order with the rendered text, and moving to a match there renders the file (loading a large one) and holds the match in place with the same reveal; a review diff keeps its line numbers, separators and no-newline marker out of find (and a note or card shown in place of a diff), so a file's matches are the same before and after it renders; a match in a stand-in stays within one line, as a rendered row's does, and a selected one is kept by its place in its file.

### D11. Merge readiness, read-only; merging happens on GitHub

Uatu does not merge (owner decision). On 2026-10-01 GitHub made its async merge API the recommended way to merge programmatically, and the synchronous REST merge and GraphQL `mergePullRequest` don't support merge queues or stacked pull requests (generally available since 2026-10-06). Merging also carried the most drift for the least added value: method gating, head pinning, branch deletion and the pending-review discard sequence. GitHub's own UI handles queues, rulesets and stacks correctly, so Uatu links there.

- **Readiness** comes from the detail payload: `repository { mergeCommitAllowed, squashMergeAllowed, rebaseMergeAllowed, deleteBranchOnMerge }` and `pullRequest { state, isDraft, mergeable, mergeStateStatus }`, normalized to `mergeReadiness { mergeable, blockers[], allowedMethods[], deleteBranchOnMerge }`. `blockers` lists every reason GitHub would refuse now (draft, conflicts, changes requested, required reviews, failing or running required checks, behind the base, mergeability still computing), most important first. Unknown `mergeStateStatus` values map to a generic blocker, never a throw.
- **Shown** read-only in two places: the Pull request pane's always-visible summary line (checks count and the first blocker, with a count of the rest) and its details (every reason, the merge methods, whether GitHub deletes the head branch), and at the end of Conversation, where GitHub has its merge box. When the viewer has pending review comments, readiness says `You have N pending comments — finish your review before merging on GitHub.`
- **Merging** is a link to the pull request's GitHub page: a prominent `Merge on GitHub ↗` when it is ready, otherwise a secondary `View on GitHub ↗` (merging is blocked, so the link is for reading). No route, service method or dialog merges, deletes a branch on GitHub, or touches a local branch, remote-tracking ref or worktree.
- *Revisit* merging from Uatu on the async merge API once GitHub Enterprise Server has it and merge queues and stacks are understood there.

### D12. Opening any PR as a Hub worktree

Wherever the open-PR list ends up (Q2), it offers **Review in worktree** only in a Hub. The client matches each row to an existing checkout using the worktree inventory it already reads (`/api/hub/worktrees`), keyed by the PR's local branch name: `headRefName` for same-repository PRs, `pr/<n>` for forks. A match offers **Open** instead.

- **Same-repository PR:** the client runs the existing worktree fetch, then sends the existing `remote-tracking` request for `<remote>/<headRefName>` against the repository's main workspace, or `existing-local` when a local branch of that name already exists (checked out as it is). No Hub change is needed, and the branch can be pushed to normally.
- **Fork PR:** new mode `{ mode: "pull-request", pullRequest: { number, remote } }`. The Hub validates that the number is a positive integer and that `remote` is configured in the parent. It then fetches `refs/pull/<n>/head` with the parent's credentials through `worktree-fetch.ts`'s environment. If `pr/<n>` does not exist, it creates the branch at the fetched commit and sets `branch.pr/<n>.remote=<remote>` and `branch.pr/<n>.merge=refs/pull/<n>/head`, so `git pull` updates it and detection finds it (D4). An existing `pr/<n>` with that exact upstream is checked out as-is (never reset); any other existing `pr/<n>` is a conflict. The recorded creation origin is `refs/pull/<n>/head`.
  - *As built:* the fetch writes `refs/pull/<n>/head` into an operation-scoped scratch ref under `refs/uatu/` (no branch, no `FETCH_HEAD`), reads the commit back and deletes the ref; a missing ref is `ref-unavailable`, whose message says the remote may not be the pull request's GitHub repository. After the journal reaches `creating`, a new `pr/<n>` gets its `remote`/`merge` configuration first and then `git branch --no-track` at that commit, so a crash leaves at most configuration, or a branch with exactly the upstream the retry reuses. A reused branch is never fast-forwarded; the success result's `pullRequestHead` (12 hex digits, beside `checkout.head`) lets the client say when it differs. The remote must be configured in the repository (checked with a read-only `git config`, before any fetch).
  - *Refusing a foreign `pr/<n>`:* an existing `pr/<n>` with another upstream, or none, stays refused (`branch-exists`) rather than adopted: it may be somebody's own branch. The message says how to fix it: delete or rename the local branch `pr/<n>`, or set its upstream to `refs/pull/<n>/head` on the remote.
  - *Known limit, origin unknown after a crash:* when a crash leaves `pr/<n>` made but not checked out, the retry checks that branch out as it is, and a reused branch records no creation origin. The new checkout's provenance then reads `origin unknown` in the Hub's worktree lists, though its upstream still names the pull request. Accepted: it is rare, and nothing is lost.

Naming: `pr/<n>` is unambiguous, cannot collide with a fork's `main` or `patch-1`, and reads clearly in the worktree picker, whose child names are exact branch names. Destinations follow the existing `<main>.worktrees/<safe-branch-folder>` rule. The Hub never calls GitHub: the PR number and remote are all it needs.

*Alternative:* a Hub-side GitHub lookup that derives the head itself. Rejected: it would add a second GitHub access path in the Hub process.

*Alternative:* materializing fork heads as `refs/remotes/<remote>/pr/<n>` and reusing `remote-tracking`. Rejected: the next `fetch --prune` deletes such refs, and the upstream would be wrong.

### D13. Rendering GitHub content

The child renders each Markdown body (`body`, never GitHub's `bodyHTML`) with `renderMarkdownToHtml` from `src/render/markdown.ts`, which applies the GitHub-modeled sanitize schema. It does so without local-document link rewriting: relative URLs resolve against the PR's GitHub URL (built as a `baseUrl` option on `renderMarkdownToHtml`, applied after sanitizing; `src/github/markdown.ts`), and links open in a new tab through the existing preview link handling. Plain strings (titles, logins, branch names, check names, GitHub error messages) are escaped with `escapeHtml` on render. Avatars are not loaded. Images in bodies load from their GitHub URLs, as remote images in documents do. Images that are private-repository attachments may not load (see Risks).

### D14. Security

- **Token:** stays in the child's environment and `gh` config (D2). No route echoes environment, config paths or stderr.
- **Requests:** writes are POST/DELETE only. Through the Hub they pass session authentication and the same-origin check in `src/hub/server.ts`. Directly, they pass `hasValidWorkspaceCredentials` and `isAllowedOrigin`, as `/api/repositories/refresh` does.
- **Input:** validation precedes any `gh` call: integers, enums, path in the PR's changed files, body length.
- **Repository identity:** always derived server-side (D3). Clients address repositories by repository id and PRs by number only.
- **Attribution:** every action runs as the credential's GitHub account. The UI shows `@viewer` on each composer and dialog. In a multi-user Hub, a second Hub user acting in the workspace posts as the token owner; the UI says so, and the existing shared-credential warning applies.

### D15. Testing without GitHub

- **Unit:** `gh.ts` runs against a fake `gh` executable written into a temporary directory on `PATH`. The fake records argv and stdin and replays scripted status, headers and JSON. It covers the version floor, missing binary, `--hostname`, stdin-only variables (including a body starting with `@`), and each error class. `remote.ts`, `normalize.ts`, `anchoring.ts`, the D11 gating table and the scheduler (fake clock) are pure tests.
- **Service:** `service.ts` runs against an in-memory `FakeGitHub` transport (`tests/fixtures/github-fake.ts`) holding repositories, PRs, timeline, threads, pending reviews and merge state, and implementing the GraphQL operations and REST paths used here, keyed by operation name. Real temporary Git repositories cover detection, base override and anchoring.
- *As built (task 1.4, 2.4):* `tests/fixtures/github-fake.ts` is a transport-level fake over one hand-written fixture, `tests/fixtures/github/acme-widgets.json`, which follows GitHub's documented schemas and is marked as not recorded. The unit tests run the real service over it with real temporary repositories. For now, the e2e server serves the existing service-level fake (`src/github/fake.ts`), switched on per test by its reset (`github: true` or a scenario name) instead of a separate control route; scenario changes go through the fake's existing `/api/github/dev/scenario`. Since stage C the e2e server also serves the real service over the transport fake (`github: "transport"`), with `/__e2e/github` making #42 the workspace's own pull request over a local bare remote (`own-pull-request`) and moving its head on that remote (`push-head`).
- **E2E:** `tests/e2e/server.ts` injects the service with `FakeGitHub` and a test-only `/__e2e/github` control route (scenario reset, push a new head, set mergeability, simulate rate limit or no credential), listed in `api/exclusions.yaml` as `scope: test`. `testdata/` gains a fixture repository with an `origin` remote URL on `github.com` and a local bare remote for fetches. Feature files: `tests/e2e/pull-request-read.e2e.ts` (including merge readiness), `pull-request-base.e2e.ts`, `pull-request-worktree.e2e.ts` (Hub fixtures, real Git, `refs/pull/<n>/head` created in the bare remote with `git update-ref`), `pull-request-review.e2e.ts`. A guard test asserts the e2e server never constructs the real `gh` transport.
- **Manual acceptance** against a sandbox GitHub repository happens once, before merge, by the project owner. It covers the D7/D8 claim that exact-base hunks match GitHub's, the pending-review mutations, and readiness against github.com's merge box.

### D16. Contract and revisions

- `RepositorySnapshot.github` would have been an addition to a closed public schema (a `WORKSPACE_API_REVISION` bump); D5's decision keeps the summary off the snapshot, so no workspace revision changed.
- The `pull-request` mode on `CreateWorktreeRequest` (and `pullRequestHead` on its result) is a Hub API change: `HUB_API_REVISION` 16 → 17, done with task 4.3.
- The Hub change goes into `api/openapi.yaml`, `api/contract.json`, `x-uatu-revisions` and `api/CHANGELOG.md` under Unreleased, with examples, and must pass `bun run api:validate`.
- `BUNDLED_WEB_REVISION` is unchanged: nothing existing is reshaped.
- The `pull-request` compare-base mode and `CompareBase.pullRequest` (D7) land on the open `RepositorySnapshot.base` object, so no revision changes; `api/CHANGELOG.md` notes them in their own additive entry.

## Risks / Trade-offs

- **GitHub's PR diff base could differ from `merge-base(baseRefOid, headRefOid)` in edge cases**, such as a base that was force-pushed or a stale `baseRefOid` after a base retarget. → GitHub rejects a line outside its diff, and Uatu shows that error without posting. Changing the base triggers re-detection. Manual acceptance covers a PR whose base advanced.
- **The `pr/<n>` checkouts from forks are read-only in practice.** → Stated as a non-goal and in the PR summary: "Changes here cannot be pushed to the fork".
- **GitHub budget with many open workspaces.** → No timer: requests follow user activity (D6), with a focus throttle and rate-limit back-off. The cost is that a change on GitHub shows only on the next refresh event.
- **`gh` behavior differs across versions.** → Only `gh api` is used; the floor is checked; the fake `gh` pins the expected invocation shape.
- **Shared Hub users post as the token owner.** → `@viewer` is shown on every write, and the existing credential-sharing warning applies.
- **Private-repository image attachments may not render** because the browser has no GitHub session. → They show as broken images with alt text; the PR link opens GitHub.
- **Split layout or wrapping could interact badly with annotations.** → Task 5.1 spikes it first; the D10 fallback keeps the contract.
- **A reviewer may want to comment while editing locally.** → Uatu explains why commenting is unavailable and lets them comment on github.com. A stash-free "comment on PR head" view is a possible follow-up.
- **The Viewing strip's `← Back` forgets its location across browser history and reloads.** → It falls back to the branch's own pull request (else the default document), which is always a sensible place to land; the reader's earlier location is still one browser Back away.
- **Adding a PR entry point to the worktree picker would reopen its approved UX.** → Q2 leaves that choice to the UX review. The Hub API mode (D12) works for any entry point.

## Migration Plan

All additions are optional and phase-gated. Older clients ignore `RepositorySnapshot.github`; older Hub API clients never send `pull-request` mode. Rollback removes the routes, field and mode together. No persisted state is introduced by the server side: the pending review lives on GitHub. If the UX review chooses a sidebar pane, its visibility uses the existing pane-state storage, which ignores unknown ids.

## Open Questions

The first two are open by the project owner's decision, pending a separate UX review that may propose larger UI changes. The specs avoid committing to either, and the tasks that depend on them are marked provisional. Static mockups that illustrate one possible answer (suggestions, not decisions) are in `/tmp/uatu-pr-mockups/`, files `01-pr-pane-and-conversation.png` through `06-no-credential-and-states.png`.

- **Q1. Where the pull request lives as a surface.** Settled: option (a), a Pull request pane plus a `pull-request` preview target (`?pr=<n>`), with the `sidebar-shell` and `github-pull-requests` deltas this change carries. Options:
  - (a) **Own preview target:** a Pull request sidebar pane for the summary and list, plus a `pull-request` `PreviewMode` kind at `?repository=<id>&pr=<n>`, like commit previews. This is the smallest change to existing patterns. It would need `sidebar-shell` and `document-routing` deltas.
  - (b) **View mode:** a "Pull request" mode beside Rendered/Source/Diff for the workspace, with the summary in Change Overview. Fewer new surfaces, but the view-mode chooser is per document today.
  - (c) **Workspace "review mode":** a mode that reorganizes the workspace around the PR: file list from the PR, diff-first preview, conversation and review controls together. It fits a review workflow best and is the largest change.

  Whichever wins, the server contract (D5), anchoring (D8) and review model (D9) are unchanged. The choice decides the client modules in D1, the URL shape behind the spec's "addressable by URL" requirement, and any `sidebar-shell`/`document-routing` deltas.
- **Q2. Where "open any PR" lives.** Settled by the change `add-workspace-switcher`: the pull request list lives in the workspace switcher's Pull requests section, and the separate picker is retired. In a Hub, each checked-out repository's list later moved under its Checkouts group (D19). The options were:
  - (a) the worktree menu (picker and Hub dashboard dialog), which reopens the approved worktree UX;
  - (b) the PR surface from Q1, as a list of open PRs;
  - (c) the Hub or Navigator, as a repository-level PR list beside workspaces.

  The Hub API mode (D12) and the list route (D5) serve all three. The choice decides which client module hosts the list and whether `hub-dashboard` needs a delta.
- **Focus throttle and back-off cap.** The 15 s focus throttle and the 10 min back-off cap are starting points, to be tuned with real usage. Changing them affects no spec.
- **GitHub-only Markdown niceties.** Whether to linkify `#123`, `@user` and commit SHAs in rendered bodies, as github.com does. This is a rendering refinement that does not change the contract.
- **The exact `gh` floor.** `gh api --input` and `--hostname` predate 2.0, but confirm the floor in task 1.2 against the oldest `gh` the Hub accepts. If a newer floor is needed, raise it in one place.
