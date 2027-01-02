# Base paths and the hub

A session child is relocatable under a path prefix: `--base-path /s/uatu/`,
which the hub passes when it spawns a child, moves the entire HTTP surface — routes, assets, PWA scope, pushState
document URLs, the terminal cookie's `Path` — under the prefix, with `/` as
the byte-for-byte-unchanged default. Server-side, `buildRoutes` prefixes its
static keys and the fetch fallback 404s anything outside the prefix;
client-side, every server-relative URL flows through `appUrl()` in
`src/shared/app-url.ts`, which reads the `<meta name="uatu-base-path">` the
server injects into the shell (`relocateShellHtml` in
`server/navigation.ts`, which also rewrites the HTMLBundle's root-absolute
chunk references). A structural test (`shared/app-url-discipline.test.ts`)
fails any module that builds a root-relative `/api`/`/assets` URL outside
the helper, or a workspace's Hub page (`/s/<id>/`) outside
`hubWorkspaceUrl()` beside it.

The consumer of that relocatability is **the hub** (`uatu hub`, `src/hub/`):
a self-hostable daemon that keeps a workspace registry of absolute folder
paths (stable collision-suffixed slugs; folders are added through a
server-side directory browser or the API — there is no workspaces root;
`backend` field reserved for a future container/VM backend), starts one
loopback-bound session child per workspace through
the `SessionBackend` interface (`hub/backend.ts`: URL on stdout, held stdin
as orphan backstop, SIGTERM), which yields a **session link** for each
running session, and
reverse-proxies HTTP and WebSockets under `/s/<id>/` from a single
TLS-terminating, login-gated port (`hub/proxy.ts`, `hub/auth.ts`,
`hub/server.ts`). Authentication is a server-side session store in the hub's
state dir: login mints an opaque session id (recorded with user, issue time,
and a device label), browsers carry it in the session cookie, native
clients carry the same id as `Authorization: Bearer`, and both transports
resolve through one store lookup — so sign-out and the dashboard's
per-device revocation kill a session everywhere, immediately. The cookie
is `uatu_hub` at the scheme's default port and `uatu_hub_<port>` on any
other port (`hub/auth.ts`). Browsers scope cookies by host, so without the
suffix port-forwarded hubs on one host would share a jar. Login is
required on every interface, loopback included; there is no trusted local
mode. The hub is a trusted intermediary: it authenticates the client and
validates its Origin (bearer requests are exempt — they carry no ambient
credential), then forwards loopback-shaped `Host`/`Origin` headers and
brokers the child's session token server-side — children keep their
localhost security model unchanged and are never network-reachable. A few
session-path routes never reach the child at all: `/api/personal-state` and
`/api/activity-viewed` carry facts about the hub's authenticated user rather
than about the workspace, so the hub answers them itself, behind the same
Origin check as any other session-path write. Live
updates do not go through the proxy; [Live delivery](./live-delivery.md) covers
them.

What the Hub and a workspace session agree on privately is the **session
contract**, declared once in `src/session-contract/` and imported by both
sides (never by the browser bundle; session code does not import `src/hub/`
for it). It covers the spawn shape (`sessionServeArgv`, stdin/stdout/stderr
as pipes, descriptor 3 as a private socket), the ready line
(`http://127.0.0.1:<port><basePath>?t=<token>`, one formatter and one
parser), exit when stdin closes, the fd-3 policy bootstrap and readiness
proof, chat-policy signing, the headers that cross the hop (the
`x-uatu-hub-*` strip rule, operation receipt, replay resync, page origin),
the `/s/<id>/` base path, and every internal session path. The session
mints its token in the serve assembly (`mintSessionToken`), not in the
document watcher. A backend start yields a **session link**
(`session-contract/link.ts`), and Hub code addresses and trusts a running
session only through it: `link.url()` builds the session URL with the
Hub-held token applied as `t`, `link.requestHeaders()` and
`link.forwardHeaders()` shape the loopback `Host` and `Origin`, and
`link.sign()` signs chat policy while policy trust is ready.
`classifySessionPath(method, suffix)` decides what the Hub does with a
session path from the method and path alone: refuse a per-stream source
with 410, refuse an internal route that only the Hub calls (the readiness
proof and the account-change notice) with 404, forward a discard with a Hub-scoped operation id, sign a policy
action, tap a conversation snapshot, pass media untransformed, or forward.
`src/session-contract/session.integration.test.ts` starts one real session
and checks each of these expectations against it.

The hub also owns Git worktrees: a linked checkout is a child workspace of
the main one it forks from, sharing its Git objects and repository
configuration. `src/hub/worktree-service.ts` composes the service — Git
probes and the coordinator (`worktree-git.ts`), non-force creation
(`worktree-create.ts`), credential-aware fetch (`worktree-fetch.ts`),
deletion preflight and the confirm-stop-fence-recheck-remove sequence
(`worktree-delete.ts`), the rename guard (`worktree-rename-guard.ts`), the
durable intent/provenance journal with restart recovery
(`worktree-journal.ts`), Git-backed reconciliation on open/activity/manual/
periodic cadence (`worktree-reconciler.ts`), and onboarding
(`worktree-registrar.ts`) — and answers every operation through one
session-authenticated JSON family, `worktree-api.ts` at
`/api/hub/worktrees` (`GET ?source=` inventory, `POST
/{fetch,create,open,preflight-delete,delete,register,forget}`), published
like any other hub route with no separate progress poll: each call answers
its own bounded outcome, and a safety refusal is an ordinary `{ok: false,
error}` response rather than a transport failure. `forget` ("Remove from
Uatu") touches no files and, given a workspace id registered to that
repository, reads no Git, so a family whose checkouts were deleted outside
Uatu is still removable:
its worktrees first, then the main workspace. The dashboard learns which
folders are gone from `/api/hub/state`'s `availability: "missing"`, which
covers a top-level workspace as well as a linked worktree; it is read with a
stat rather than Git (only `ENOENT`/`ENOTDIR` mean gone: a folder the Hub
cannot stat is never reported missing), and the short cache of a worktree's Git probe never
outlives its folder, so a deletion shows on the next state read. A workspace
still running when its folder went is offered removal too; `forget` stops it
first. The forget dialog names that state instead of promising files "remain"
(a checkout or a workspace folder, by the dashboard row's own
classification, since the Hub cannot tell a deleted repository from a deleted
docs folder), and it explains
a main workspace's registered worktrees up front rather than offering a
confirmation the Hub would refuse. `src/shell/worktree-dialog.ts`
is the one client for that family — a shadow-DOM dialog embedded both in
the in-workspace switcher (its **+ New** and each Checkouts row's More
actions, `shell/switcher-checkouts.ts`) and the hub dashboard (`hub/pages.ts`, its rows `hub/dashboard-page.ts`), which
decide a row's Delete worktree, Remove from Uatu and Retry refresh by its one
rule, `worktreeRowActions` — and `shell/worktree-live.ts` refreshes an open
register list (the fork menu's `Register worktree…`, the checkouts Git lists
that Uatu has not registered) from the live stream's cursor-free `worktrees`
topic without touching the page's own document or conversation selection. Design rationale (safety
model, provenance, parent credential inheritance) is in
`openspec/changes/archive/2026-09-20-add-git-worktree-workspaces/design.md`.

Creation has four modes: `new-branch`, `existing-local`, `remote-tracking`
and `pull-request` (design D12 of `openspec/changes/add-github-pr-review/`).
A pull request is named by number and by one of the repository's configured
remotes; the Hub never calls GitHub. Inside the repository's fence,
`fetchPullRequestHead` (`worktree-fetch.ts`) fetches `refs/pull/<n>/head`
alone, with the parent's credential policy and the same prompt-free
environment as Fetch remote branches. The fetch writes into an
operation-scoped scratch ref under `refs/uatu/`, which is read back and
deleted. `--refmap=` prevents a configured fetch mapping from also updating
a local branch. The fetch writes no `FETCH_HEAD`. A ref the remote does not
publish is `ref-unavailable` (a wrong number, or a remote that is not the pull
request's GitHub repository), and nothing is journaled. The checkout is on
local branch `pr/<n>` (`pullRequestWorktreeBranch` in
`shared/worktree-branches.ts`; the folder follows the usual
`<main>.worktrees/pr-<n>` rule). A new `pr/<n>` is made after the journal
reaches `creating`: first `branch.pr/<n>.remote` and `.merge` (so `git pull`
follows the pull request and the child's detection finds it), then
`git branch --no-track` at the fetched commit, then the ordinary `git worktree
add`. A crash after the upstream is written leaves only configuration. A
crash after the branch leaves a `pr/<n>` with exactly that upstream, which the
retry reuses. An existing `pr/<n>` with exactly that upstream is checked out
as it is, never reset or fast-forwarded, and the result's `pullRequestHead`
lets the client say when it differs. Any other `pr/<n>` is `branch-exists`.
Such a checkout is read-only in practice: its upstream is a pull ref, so
pushes do not reach the fork. A same-repository pull request needs no new
mode. The client runs `fetch`, then checks out the head branch with
`existing-local` when it exists locally, else `remote-tracking` on
`<remote>/<head>`, which keeps it pushable.

Deletion's safety inspection (`inspectRemovalSafety` in `worktree-delete.ts`)
returns the first blocker in a fixed order — identity, Git lock, nested linked
worktree, Git operation markers, then submodules and nested repositories: the
checkout's own `<gitdir>/worktrees/<id>/modules` store, a `.git` at the root of
any untracked or ignored directory entry, and, from `git ls-files --stage` on
every inspection, populated gitlinks and any ancestor directory of a tracked
path or status entry — Git removes a repository nested in tracked content even
without force. A candidate holds a repository if it has a `.git` entry, or, as
a bare repository or administrative directory, a non-directory `HEAD` with
`objects/` and `refs/` directories or with a `commondir`/`gitdir` file; Git
lists an untracked bare repository's files one by one, so this is what keeps
its history from passing as ordinary untracked data. Those candidates are
de-duplicated in linear time, sorted (so the path a refusal names is
deterministic) and checked with at most 32 candidates in flight. The status and index listings run
with a 60-second timeout and the index with a 64 MiB output bound (the
runner's defaults are 10 seconds and 4 MiB). An unreadable status, index or
folder, an exceeded bound, or a path that did not decode as UTF-8 fails closed
as "could not be inspected". Tracked changes, untracked files and ignored files
are not blockers: they come back as a local-data description — per-category
counts and up to `WORKTREE_LOCAL_DATA_SAMPLE_LIMIT` (shared with the contract
parser) sorted checkout-relative samples — plus a SHA-256 fingerprint over a
domain tag, the checkout id and every `XY` status/path entry sorted by path.
Preflight publishes it as `localData`; a delete must echo the fingerprint as
`localDataFingerprint`, and one helper, `localDataRefusal`, re-verifies it at
all three checks under the fence (the fenced re-preflight, the post-stop
recheck, and the final probe immediately before Git), refusing a missing or
stale acknowledgement as `local-data` (a stale one with `retry: refresh`). Nothing is stored between preflight and
delete, and the journal is unchanged. Removal is `git worktree remove` without
force by default; `removalRequiresForce` adds a single `--force` only when the
final, fingerprint-matched data has tracked or untracked entries (Git deletes
ignored files without force), and `buildWorktreeRemoveArguments` refuses any
argument list with more than that one force (`-ff` counts as two), so a lock
is never overridden. The removal runs with its own ten-minute timeout, since
deleting a large ignored `node_modules/` can take far longer than a probe.

## The workspace switcher

The capability is specified in `openspec/specs/workspace-switcher/`. The switcher names the checkout the page is *working in* (its files, terminal and agent) in the same words everywhere, and is the way to another checkout. It is offered in a Hub, or with GitHub data; its pull request parts are under [The switcher's pull requests](./pull-request-review.md#the-switchers-pull-requests).

| Piece | Where |
|---|---|
| Faces: the touch tab bar's fifth control `#switcher-button` (outside the tablist, about 1.5 cells; branch glyph, the checkout's name cut in the middle, the attention badge; one line on a short screen) the desktop chip `#hub-control` (hidden on touch), and the collapsed sidebar rail's glyph `#rail-switcher`, which opens the panel beside the rail | `src/shell/switcher.ts`, `src/index.html` |
| The dialog `#hub-menu`: a body-level `role="dialog"` (not a modal `<dialog>`, which would make the worktree fork menu inert; + New mounts that menu inside the panel, within its `aria-modal` boundary), a full-height sheet on touch (two columns on a short screen), a panel under the chip on desktop, its left edge held inside the viewport. Status card (Working in, Start while stopped), one search combobox over the Checkouts listbox (`aria-activedescendant`), footer; the Checkouts section folds away, heading and all, while it has no row and no **+ New** to carry (a search that matches nothing, or a Hub whose only workspace is this plain folder); Escape closes and focus returns to the opener. While it is open the find and terminal shortcuts are held (`holdShortcutsWhile(switcherOpen)` from `src/shared/shortcut-hold.ts`, wired in `app.ts`), so ⌘F, ⇧⌘F and Ctrl+` cannot change the surfaces behind it | `src/shell/switcher.ts` |
| The Hub's part, on a page with the proxy's `uatu-hub` marker and a `/s/<id>/` base path (its Hub URLs built with `hubUrl()`), registered through `registerSwitcherHub` once the Hub answers (a first read that gets no answer, or a 5xx, 408 or 429, is asked again on a backoff, `HUB_PROBE_RETRY_DELAYS_MS`; any other refusal means no Hub): the Hub list and live activity (the attention badge counts each workspace by the state its row shows, `classifyCheckoutState`), the status card's facts and Start, Checkouts rows (two lines, ordered by `checkoutRank`, sharing one `classifyCheckoutState` classifier with `checkoutStateWord`; `<a role="option">` and row wrappers kept as the same DOM nodes and updated in place across refreshes, regrouping and disambiguation by `switcher-checkouts.ts` and `reconcileCheckoutEntries`, with live renders deferred while a pointer press is in flight so a newly inserted heading never swallows release; with more than one repository, `groupCheckouts` puts them in one `role="group"` per repository under a small sticky heading, the current repository first, folders outside any repository last as "Other folders"; without headings, `layoutCheckouts` keeps one list in `checkoutRank` order across the repository and plain folders; repositories sharing a name carry the shortest distinguishing tail of their path in the heading, the whole path in the group's name). One family rule (`checkoutRepositoryKey`: a child's parent, or a top-level Git checkout itself) groups the rows and names the status card's repository; fork eligibility (`createWorktree`) stays separate. A stopped row starts on a plain click or Enter only, so a modified or middle click opens its session URL elsewhere; a missing or conflicting row has no `href`, and a click on a row the Hub no longer lists or now reports unavailable is cancelled (a refresh deferred by the press may leave the old `href` until release). Each row sits in a `role="none"` item; its **More actions for <name>** button (32px, 44px on touch; a Tab stop) is no option, so it lives outside the listbox, which owns only options and repository groups: in the row actions layer after it (`.switcher-row-actions`), in row order, laid over its row's right end after every render and whenever the listbox's size changes (a `ResizeObserver`), and present when `worktreeRowActions` allows anything: Delete worktree, Remove from Uatu (both open the worktree dialog over the switcher, which stays open) and Retry refresh (`retryWorktreeRefresh`, which the dashboard's inline Retry refresh runs too: an authoritative worktree inventory read for linked/conflicting checkouts, then a Hub list read) for a missing or replaced row. The item, its link and its button keep their nodes for as long as the workspace is listed, so an active press, an open menu and focus survive live refreshes; an open row menu follows the facts (`setItems`, keyed by stable item ids) and closes with focus restored inside the switcher if its row is filtered out. A start of the current session keeps the card at `Starting…` until the Hub reports it running (or confirmation times out so recovery stays possible). **+ New** for the current repository opens the worktree menu; both menus are `openWorktreeMenu`'s, mounted in the panel and handed to `onOpen` before they take focus, so the dialog's focus guard already knows its own popup from the page behind; Escape or Tab closes a menu onto its button, a worktree dialog gives focus back to it (or, when its row went, to where the dialog starts focus: `focusSwitcherControl`), and Escape never reaches a surface behind (the Outline or the terminal panel's capture listener, whose Ctrl/⌘+` shortcuts yield to the open switcher as well); the footer holds Hub dashboard and Settings. Sign out stays on the Hub's own pages | `src/shell/hub-nav.ts`, `src/shell/switcher-checkouts.ts`, `src/shell/checkout-model.ts` |
| Pure rules: the spoken name, middle truncation, search matching, arrow-key movement, the start words, the distinguishing path tails | `src/shell/switcher-model.ts` |
| Back from the Hub's pages: a session page remembers where it is (workspace slug and registered folder, path with query and fragment, a label such as `uatu · docs/hub.md`) in `localStorage` under `uatu.hub.return-v1:<base64url user>`, written only while shown (on the Hub's answer, on a stopped registered workspace page via `recordStoppedHubReturn`, after every in-app URL change: each site that pushes or replaces the session URL does so through `setSessionUrl()` (`shell/history.ts`, `preview/anchors.ts`, `chat/ui.ts`, `terminal/client.ts`), which remembers the location after the history call, Back/Forward, `pageshow`, `pagehide`, becoming visible), never as it is hidden, so event order between tabs cannot let a background tab win. The Hub's proxy adds `<meta name="uatu-hub-user">` with that scope and `<meta name="uatu-hub-path">` with the serving folder path to session HTML, pinning the page to its serving registration from HTML serve time so a stale tab whose slug is later reused for another folder never overwrites Back with the replacement. The dashboard, Settings and Add workspace show `← Back to <label>` in one bar pinned to the top of the viewport (a compact pill on desktop, a full-width 44px row at 600px and below; `scroll-padding-top` keeps anchored panes clear of it) only while `/api/hub/state` lists the workspace present at the remembered folder (accepting valid session URLs with or without a trailing slash; a forgotten slug minted again for another folder hides it); `Stopped` when it is, whose session URL already offers Start and reloads onto the same location. The bar reads the state at mount, on a page-cache restore, on a `storage` event for its key and when its tab becomes visible, and the pages announce each of their own reads (`uatu:hub-state`, through `readHubState`: the dashboard's refresh, Add workspace's after a folder change, Settings'), so a stop or removal there, or a location another tab remembers, updates it without a reload; a read that fails (no answer, or an error answer) leaves the bar as the last good read showed it | `src/shell/hub-return.ts`, `src/shared/hub-return.ts`, `src/hub/hub-return.ts`, `src/hub/proxy.ts` |

End to end, `tests/e2e/workspace-switcher.e2e.ts` and `hub-switcher.e2e.ts` drive the switcher through a real Hub at 1440×1000, 390×844 and 844×390, `tests/e2e/worktree-ui.e2e.ts` ("the switcher's row actions") its rows' More actions with real worktrees, and `tests/e2e/hub-return.e2e.ts` the Back control; the shared hit-test and 44px checks are in `tests/e2e/touch-target-helpers.ts`.

The session child is `uatu serve`, and it is no longer a user command. A
user-shaped invocation (`uatu serve`, the removed `watch` alias, a bare
`uatu <path>`) prints the hub bootstrap steps and exits non-zero
(`serveRemovedText` in `cli/parse.ts`). `serve` runs only for the hub's
spawn, whose `--exit-on-stdin-close` marks the supervisor contract, and for
source runs (`bun run src/cli.ts serve …`, detected from the script path in
`Bun.argv[1]`), which the repository's own tests use. `bun run dev` starts a
dev hub (`scripts/dev-hub.ts` with `dev/hub.json`). Operator documentation lives in
`docs/SELF-HOSTING.md`;
the design rationale (single-origin proxy over port-per-session, restart
semantics, trust model) in `openspec/changes/add-uatu-hub/design.md`.
