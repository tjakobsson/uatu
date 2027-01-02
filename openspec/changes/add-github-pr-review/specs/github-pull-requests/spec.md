## Purpose

Lets a reviewer see the GitHub pull request behind a checkout, browse the repository's open pull requests, read a pull request's description and conversation, and see whether GitHub would merge it, inside Uatu, using the GitHub CLI credential the workspace already has. Uatu never merges: merging links to the pull request on GitHub.

## ADDED Requirements

### Requirement: The GitHub repository is resolved from the checkout's remotes
For each Git repository in a workspace, the server SHALL resolve one GitHub repository (host, owner, name) from the checkout's remotes, never from client input. A remote selected as the base repository with `gh repo set-default` SHALL win, then `upstream`, then `origin`. A host other than `github.com` SHALL count as GitHub only when the GitHub CLI is authenticated for it.

#### Scenario: Origin points at github.com
- **WHEN** a repository's only remote is `origin` with URL `git@github.com:acme/widgets.git`
- **THEN** the resolved GitHub repository is `github.com/acme/widgets`

#### Scenario: Fork workflow with an upstream remote
- **WHEN** `origin` points at `github.com/me/widgets` and `upstream` points at `github.com/acme/widgets`, and no default repository was set with `gh repo set-default`
- **THEN** the resolved GitHub repository is `github.com/acme/widgets`

#### Scenario: GitHub Enterprise host with a credential
- **WHEN** `origin` points at `https://ghe.example.com/acme/widgets.git` and the GitHub CLI is authenticated for `ghe.example.com`
- **THEN** the resolved GitHub repository is `ghe.example.com/acme/widgets`

#### Scenario: Remote on an unknown host
- **WHEN** the only remote points at a host that is neither `github.com` nor authenticated in the GitHub CLI
- **THEN** the repository's GitHub status is `not-github` and no GitHub request is made

### Requirement: GitHub access uses the workspace's GitHub CLI credential
The server SHALL reach GitHub only through the GitHub CLI available to the workspace session, with the credential the session was started with. It MUST NOT read, store, or forward the token itself. The token, CLI configuration, and raw CLI error output MUST NOT reach the browser.

#### Scenario: Responses carry no credential material
- **WHEN** any GitHub-backed route answers, successfully or with an error
- **THEN** the response contains no token, CLI configuration path, environment value, or raw CLI stderr
- **AND** an error carries a classified status and, at most, GitHub's own bounded error message

#### Scenario: Write text is never interpreted by the CLI
- **WHEN** a comment or review body begins with `@`, `-`, or contains newlines or shell metacharacters
- **THEN** GitHub receives the body exactly as written and no local file is read or option parsed from it

### Requirement: GitHub status has a defined state for every failure
Each repository's GitHub summary SHALL carry one status: `ready`, `no-pull-request`, `not-github`, `gh-missing`, `no-credential`, `no-access`, `rate-limited`, or `unavailable`. Every status other than `ready` and `no-pull-request` SHALL show a plain explanation and the next step. Last known pull request data SHALL stay visible, marked stale, during `rate-limited` and `unavailable`.

#### Scenario: GitHub CLI is missing or too old
- **WHEN** a repository's remote is on `github.com` and the GitHub CLI is not installed (not on the session's path) or is older than the supported minimum version
- **THEN** the status is `gh-missing`, not `not-github`, and the explanation names the minimum version and how to install it
- **AND** a host other than `github.com` can be confirmed as GitHub only through the GitHub CLI, so without it that remote is `not-github`

#### Scenario: No credential in a Hub workspace
- **WHEN** the session runs under a Hub and the GitHub CLI is not authenticated for the repository's host
- **THEN** the status is `no-credential`
- **AND** the explanation links to the Hub's Settings to assign a token with the GitHub CLI capability for that host, and says the workspace must restart to pick it up

#### Scenario: No credential outside a Hub
- **WHEN** the session runs outside a Hub and the GitHub CLI is not authenticated for the host
- **THEN** the explanation shows the `gh auth login --hostname <host>` command to run

#### Scenario: Token cannot see the repository
- **WHEN** GitHub answers that the repository is not found or access is forbidden, including an organization single sign-on refusal
- **THEN** the status is `no-access` and the explanation shows GitHub's message

#### Scenario: Rate limit reached
- **WHEN** GitHub reports that the rate limit is exhausted
- **THEN** the status is `rate-limited` with the reset time
- **AND** no further GitHub request is made for that host before the reset time, except one the user explicitly asks for

#### Scenario: GitHub is unreachable
- **WHEN** a GitHub request fails because of the network or a server error
- **THEN** the status is `unavailable`, the last known data stays visible as stale, and retries back off

#### Scenario: Said once per screen
- **WHEN** the summary is rate-limited while the pull request view and the Pull request pane are both on screen
- **THEN** the view's banner explains it once, the pane shows a one-line `Rate-limited · sending paused` tag with Retry, and the Files pane does not repeat it
- **AND** when GitHub named the reset time and it is still ahead, both say when sending can resume: the tag reads `sending paused until 14:32` and the banner `the limit resets at 14:32, in 12 min`
- **AND** the review bar says only why its own Discard and Finish buttons wait
- **AND** the tabs row's Review (or Finish review) and the Pull request pane's carry a drawn pause sign (two bars in a ring, not a character a font may draw as an emoji square) with the reason as their description and tooltip, so the pause is in sight where the banner and the pane's notice aren't (the file view, a phone's Preview tab)
- **AND** Finish review opens read-only under `Sending is paused until 14:32.` followed by the reason once; a disabled Submit carries only the short `Sending is paused until 14:32.`, and the dialog follows when sending resumes while it is open

#### Scenario: A read-only session is not a pause
- **WHEN** the session runs with `UATU_GITHUB=read`
- **THEN** no Review button carries the pause sign and nothing says sending is paused: the dialog's plain notice and every Review button's description say `Writes are off for this session: it reads GitHub only. Start it with UATU_GITHUB=full to send.`, and a disabled Submit carries `Writes are off for this session.`
- **AND** while that session is also rate-limited or can't reach GitHub, the pane's stale line says only `Rate-limited · as of 14:02`, the banner `Writes are off for this session; drafts are kept.` and the Files scope only how old its data is: none of them says sending is paused

#### Scenario: Retrying from a stale notice
- **WHEN** the user activates Retry on a stale notice
- **THEN** the notice says `Retrying…`, announced to assistive technology, until GitHub answers
- **AND** it then shows the fresh data with its new time, or the same refusal again with the time of this retry

#### Scenario: A retry result belongs to its status
- **WHEN** Retry said `the rate limit still holds` and GitHub's status then changes, to `unavailable` or back to `ready`
- **THEN** that retry result is gone; a later stale notice shows no retry time until the user retries again

### Requirement: The checked-out branch's pull request is detected
The server SHALL detect the pull request whose head is the repository's checked-out branch. A branch whose upstream is `refs/pull/<number>/head` SHALL map to that number. Otherwise the server SHALL match the branch's upstream branch name, or its local name, against pull request heads in the resolved repository's network, preferring an open pull request, then the most recently updated one.

#### Scenario: Branch with an open pull request
- **WHEN** the checked-out branch `feature/login` tracks `origin/feature/login` and pull request #42 has head `acme:feature/login`
- **THEN** the repository's GitHub summary is `ready` and names pull request #42

#### Scenario: Pull request checkout from a fork
- **WHEN** the checked-out branch `pr/57` has upstream `refs/pull/57/head`
- **THEN** the summary names pull request #57 without a branch-name search

#### Scenario: Branch without a pull request
- **WHEN** no pull request has the checked-out branch as its head
- **THEN** the status is `no-pull-request` and the open pull request list stays available

#### Scenario: Detached HEAD
- **WHEN** the repository's HEAD is detached
- **THEN** the status is `no-pull-request` and the explanation says no branch is checked out

#### Scenario: Merged pull request
- **WHEN** the only pull request for the branch has been merged
- **THEN** the summary names it with state Merged

### Requirement: Clients read the summary from the session on demand
Each client SHALL read the pull request summary from its session on request, on the refresh events below. The summary MUST NOT add a browser connection, live topic or polling loop, and it SHALL stay off the public repository snapshot. The summary SHALL be bounded and SHALL include number, title, URL, state, draft flag, author, base and head branch names, base and head commit ids, review decision, a checks rollup, requested reviewers, and update time.

#### Scenario: Several tabs ask at once
- **WHEN** two tabs of a workspace ask for the summary within a few seconds, for the same branch and HEAD
- **THEN** the session asks GitHub once and answers both from that answer

#### Scenario: A summary change does not re-collect Git data
- **WHEN** only the pull request summary changed
- **THEN** no repository collection runs; Git data is collected again only when the pull request association or its base changed, or a fetch brought the pull request's refs

### Requirement: Pull request data refreshes on events, never on a timer
Pull request data SHALL refresh when the checked-out branch, its upstream, or HEAD changes, when a pull request view opens, when the user returns to the page (window focus or the page becoming visible), after each of the user's own writes, and when the user asks. It MUST NOT refresh on a timer, and it MUST NOT contact GitHub because a file was edited. Returning to the page SHALL refresh at most once per short interval, however often focus changes.

#### Scenario: File edits do not reach GitHub
- **WHEN** a user saves a tracked file repeatedly while a pull request is detected
- **THEN** no GitHub request results from those edits

#### Scenario: Switching branches re-detects
- **WHEN** the checkout switches from `feature/login` to `main`
- **THEN** detection reruns and the summary reflects `main`'s pull request or `no-pull-request`
- **AND** an older Git lookup, detection or summary response cannot replace the new branch's summary or comparison base, even after switching back

#### Scenario: A checkout's remote now names a different GitHub repository
- **WHEN** the base repository's host, owner or name changes while the local directory stays the same
- **THEN** the session forgets the previous repository's pull request list, details, files, commits and base override
- **AND** late reads from the old repository cannot restore them or answer a request for the new one

#### Scenario: A comparison changes while the session reads the file list
- **WHEN** the head commit, base commit or base branch no longer matches after the last page of changed files
- **THEN** the session discards the mismatched comparison and does not cache its files or use them to validate an inline comment
- **AND** switching back to the original comparison does not expose the discarded files

#### Scenario: Several successful requests take longer than one GitHub read
- **WHEN** opening or refreshing a pull request needs the conversation, threads, several file pages and a final comparison check
- **THEN** the browser allows time for the complete operation rather than aborting after one GitHub invocation's deadline

#### Scenario: Manual refresh
- **WHEN** the user asks to refresh the pull request
- **THEN** the summary and any open pull request detail are fetched again, including while rate-limited
- **AND** branch detection runs again, even if the last answer was no pull request and the checkout hasn't changed

#### Scenario: Returning to the page
- **WHEN** the user switches back to the Uatu window while a pull request view is open
- **THEN** the summary and that pull request are read again, and what changed on GitHub meanwhile shows

#### Scenario: An incomplete file list recovers
- **WHEN** Files changed could not load files or patches and a later read supplies them without changing either commit
- **THEN** the open view shows the recovered diffs and restores applicable drafts without requiring the reviewer to reopen the pull request

#### Scenario: Leaving the page open
- **WHEN** a pull request view stays open and nobody interacts with it
- **THEN** no GitHub request is made until one of the refresh events happens

### Requirement: The workspace surfaces the detected pull request without user action
When a repository has a detected pull request, the workspace SHALL show it without the user searching for it: number, title, state or draft, author, base and head branches, review decision, checks rollup with failing check names, requested reviewers, and a link that opens it on GitHub in a new tab. It SHALL say when the checkout's HEAD differs from the pull request's head commit.

#### Scenario: Ready pull request
- **WHEN** a pull request is detected with two passing checks, one failing check, and review decision Changes requested
- **THEN** the workspace shows the number, title, `Open`, `Changes requested`, a checks rollup naming the failing check, the requested reviewers, and an Open on GitHub link

#### Scenario: Check results outside the returned page
- **WHEN** all listed checks pass but GitHub reports more checks and an aggregate failure or pending state
- **THEN** the pane and Conversation report the aggregate state and how many checks were shown, and the switcher does not show success

#### Scenario: Local checkout is behind the pull request
- **WHEN** the checkout's HEAD is not the pull request's head commit
- **THEN** the workspace says the checkout differs from the pull request head and shows the head commit's short id

#### Scenario: Several repositories in one workspace
- **WHEN** a workspace has two repositories and only one has a detected pull request
- **THEN** that repository's pull request is shown labeled with the repository name, alongside the other repository's status
- **AND** the Pull request pane's header names the repository beside the number, compactly (`acme/widgets #42`), whenever the workspace has more than one Git repository or the pull request is from another repository than the working one; a long name is cut at its end and the number stays whole

#### Scenario: No pull request
- **WHEN** no pull request is detected or the repository is not on GitHub
- **THEN** no pull request summary or placeholder is added to existing repository views

#### Scenario: A short pane
- **WHEN** the pane holding the summary is only a few lines tall
- **THEN** a top row pinned while the pane scrolls holds the state and the review decision (the number is in the pane header), and below it the title and one status line (the checks count and the first merge blocker, the count of the others before it, `Blocked (+1 more): …`, so a line cut short never hides it; up to three lines, so a blocker like `Changes were requested; that reviewer must approve.` shows whole) sit above the summary's actions, followed by the full-width `Details` row
- **AND** the review decision is never cut: `Open` and `Changes requested` fit one line in a 300px sidebar, and in a narrower one the decision wraps under the state
- **AND** the checks count reads the same way here, in Details and in the merge box: `✓ 5 of 5 passed` when all passed, otherwise each state with its word, `✓ 4 passed, ● 1 running`
- **AND** whenever what the pane says changes (the pull request, the status, the review decision, the pending count, an update on GitHub, or the fake's Reset data), the pane starts at its top, so its title row is in view
- **AND** the pinned top row covers the pane from its top edge: nothing scrolled shows above it, with Details open or closed

#### Scenario: The pane on touch fills the Files tab
- **WHEN** the Pull request pane is the expanded pane of touch mode's accordion
- **THEN** its details start open, so the pane's height holds the pull request's readiness, checks, reviewers, branches and stats instead of empty space, and the Details row still folds them
- **AND** with less to show than the room (Details folded, no pull request, no credential) the pane is as tall as its content and the folded panes' headers follow right under it, leaving no blank stretch inside the pane
- **AND** the title shows at most its clamped lines (two on touch, a viewed pull request's too), a clipped extra line never shows, a one-line title leaves no gap under it, its full text is its tooltip, and its tap box is still at least 44px tall

#### Scenario: The pane's header on touch
- **WHEN** the viewer has 1 pending comment and the Pull request pane's header shows on a phone
- **THEN** its pending count is a compact `✎ 1` pill, not stretched to the row's height, with a 44px tap box around it

#### Scenario: Refreshing by keyboard
- **WHEN** the user presses Enter on the pane's Refresh
- **THEN** focus stays on Refresh while it runs and after the pane re-renders; while busy it says so without being disabled

#### Scenario: A stale error tooltip goes
- **WHEN** reading the pull request failed (no credential) and the header's tooltip said why, and GitHub then answers
- **THEN** the tooltip is gone once fresh data arrives or the status changes

#### Scenario: The pending review stays in sight in every state
- **WHEN** the viewer has 1 pending comment on #642 and the pane turns to no pull request for the branch, no credential, or GitHub unreachable
- **THEN** the pane still says `#642: 1 pending comment` on one line (its link named `Your review of #642`) with a link to its Files changed, wherever the count is known on the page

#### Scenario: A viewed pull request on a short screen
- **WHEN** a viewed pull request with a pending comment is shown in the expanded Pull request pane on an 844×390 touch phone
- **THEN** the pane carries no note of its own (the switcher button in the bar says `#639`, and the way back is in the switcher) and the pending note keeps to `Finish your review before merging.`, so Finish review (1) and Merge on GitHub are inside the pane without scrolling; their full words stay their accessible text

#### Scenario: The way back stays in reach
- **WHEN** a viewed pull request is shown in the Pull request pane and the pane is scrolled to its end, or Details is opened, on a desktop or a touch device
- **THEN** the way back is outside the pane, never scrolled with it: the switcher chip's `Viewing #639 · ← Back` line on a desktop, and the Viewing strip at the top of the Files tab on touch
- **AND** Back is at least 24px tall on a desktop and 44px on touch, and is hit at its centre

#### Scenario: No row is cut at the pane's bottom
- **WHEN** the pane is at its default height, with Details closed or open
- **THEN** its bottom edge falls between rows: a row that would be cut is left wholly below it, and the pixels go to another pane

#### Scenario: The Details row
- **WHEN** the pane shows an open pull request blocked twice, with 5 checks and 2 reviewers
- **THEN** under the actions a full-width row reads `Details`, then muted `Blockers, 5 checks, 2 reviewers`, then a chevron; it is a button with `aria-expanded` and `aria-controls`, at least 44px tall on touch, and a bordered button on desktop that stays marked while its panel is open
- **AND** it never cuts its words: in a 300px sidebar its summary wraps rather than ending in an ellipsis
- **AND** on a touch screen 500px tall or less, which has the width and not the height, it fills the rest of the actions' line instead of a line of its own

#### Scenario: The details are separated and easy to read
- **WHEN** the details are open, on a 390×844 or 844×390 touch phone or a 1440×900 desktop, in the light or the dark theme
- **THEN** they are four separate cards, in this order: `Merge readiness` (each reason a row with an attention mark, the verdict like `2 blockers` at the heading's right, the merge notes muted under them), `Checks` (one row per check: glyph, name, its time at the right; the counts at the heading's right), `Reviewers` (avatar, login, state badge at the right; `1 of 2 approved` at the heading's right) and `Branch and stats` (Branches, Changes with the files link, Author and Repository, each a muted label with its value at the right)
- **AND** headings are sentence case, not uppercase; rows in a card are divided by hairlines; and every text in them keeps a contrast of at least 4.5:1 against its card

#### Scenario: Opening the details
- **WHEN** the user expands the details on a desktop at 1440×900, the Pull request, Change Overview and Files panes shown
- **THEN** the details float beside the pane, level with the Details row (moved up as far as it takes to show them whole), as one panel holding the four cards, whole and hit where they show; the pane's summary and actions stay in view, and the panel scrolls on its own only when the window is too short for it
- **AND** Escape closes it with focus back on Details, and so does a click outside it; a click on one of the pane's controls (Review) both closes it and reaches that control, so the review dialog opens on the first click
- **AND** it is the same floating panel whatever GitHub's status: over stale data (rate-limited, unreachable) it is opaque and on top of the preview, and only the pane's rows are dimmed
- **AND** on touch, where the expanded pane takes the Files tab, the details open in the pane itself; the title stays in view, and the pane scrolls only as far as keeps the title below the pinned top row and its bottom edge between rows

#### Scenario: One review button
- **WHEN** the viewer has no pending review on the shown pull request
- **THEN** the summary's review action is one button, `Review`, as in the pull request view's tabs row; it opens the review dialog (the verdict with nothing preselected, the summary, the pending comments, and `Add line comments`)
- **AND** with 2 pending comments it reads `Finish review (2)` everywhere and opens the same dialog
- **AND** a manual ↻ that GitHub answers shows `Updated just now` beside the number for a few seconds, and says it to screen readers

#### Scenario: Links to GitHub say they open a new tab
- **WHEN** a screen reader reaches `Merge on GitHub ↗`, Open on GitHub, or another link that opens GitHub in a new tab
- **THEN** its name ends with `(opens in a new tab)`

### Requirement: Merge readiness is shown read-only, and merging happens on GitHub
Uatu MUST NOT merge pull requests. For a shown pull request it SHALL say, read-only, whether GitHub would merge it now and every reason it would not, beside the checks and review state, the allowed merge methods and branch deletion. It SHALL link to the pull request on GitHub: a prominent `Merge on GitHub ↗` while GitHub would merge it, else a secondary `View on GitHub ↗`. When the viewer has pending review comments on the pull request, it SHALL say so before the link.

#### Scenario: Ready to merge
- **WHEN** an open pull request has its required reviews and passing checks, and no conflicts
- **THEN** the summary says it is ready to merge on GitHub and highlights `Merge on GitHub ↗`

#### Scenario: Blocked
- **WHEN** GitHub would refuse the merge because a required check is still running and a review is missing
- **THEN** the summary shows the first reason with a count of the rest, its details list both reasons, and the link is a secondary `View on GitHub ↗` that opens the pull request on GitHub

#### Scenario: Changes requested and approvals missing
- **WHEN** a reviewer requests changes on a pull request whose base requires 2 approving reviews and has 1
- **THEN** the reasons list both `Changes were requested; that reviewer must approve.` and `main requires 2 approving reviews.`: one blocker never hides another

#### Scenario: Last known readiness while GitHub can't be asked
- **WHEN** GitHub is rate-limited or unreachable while a pull request's readiness is shown
- **THEN** the conversation's merge box and the pane's status line qualify it in place, like `Last known: ready to merge · as of 09:41` or `Last known: blocked · as of 09:41` (short: the reasons are the bullets under it, not repeated in the heading), dimmed, and the link is the secondary `View on GitHub ↗`
- **AND** the pane says the readiness once: its status line, with the reasons and merge notes under Details' `Merge readiness`

#### Scenario: Pending comments
- **WHEN** the viewer has 2 pending review comments on the pull request
- **THEN** the readiness says `You have 2 pending comments — finish your review before merging on GitHub.`

#### Scenario: Merged elsewhere
- **WHEN** the pull request was merged on GitHub
- **THEN** the next refresh shows it as Merged, and no local branch, remote-tracking ref or worktree is touched

### Requirement: Open pull requests can be listed
The workspace SHALL list the resolved repository's open pull requests in the workspace switcher, newest update first, bounded to the first 100 with a link to GitHub for the rest. Outside a Hub the list is the switcher's Pull requests section. Each row SHALL show number, title, author, the draft or fork flag, the checks rollup and the review state, and the lists SHALL be filterable by text and by state. There is no separate pull request picker.

#### Scenario: Listing open pull requests
- **WHEN** the user opens the switcher in a workspace that serves GitHub data, and expands its repository's `Pull requests` in a Hub
- **THEN** the list shows each open pull request as a two-line row: `#number title`, then author, `Draft` or `Fork`, checks and review state
- **AND** a second line that doesn't fit stays inside the row, never cut at its edge and never in fragments: Fork or Draft goes whole first, then the checks, then the author ends in the line's one ellipsis; the review state (`✎ 10 pending`) stays whole

#### Scenario: Switching repositories during a lookup
- **WHEN** the reviewer changes repositories while the switcher looks up a pull request by number
- **THEN** the late answer cannot supply a result for the new repository, even for the same number

#### Scenario: Filtering the list
- **WHEN** the user types `login` into the switcher's search field
- **THEN** only pull requests whose number, title, author, or head branch matches remain

#### Scenario: Filtering by menu
- **WHEN** the user chooses `Review requested` in the `Open ▾` menu with Enter or a tap (in a Hub, the `PRs Open ▾` menu in Checkouts' heading, named `Pull request filter`)
- **THEN** the lists keep the pull requests that request the viewer's review, the heading's control reads `Review requested ▾`, and focus returns to it

#### Scenario: More than 100 open pull requests
- **WHEN** the repository has 140 open pull requests
- **THEN** `Show all` lists the 100 most recently updated, and the list ends with `40 more on GitHub ↗`, a link to the repository's pull requests on GitHub

#### Scenario: Opening the list from the Pull request pane
- **WHEN** the user activates the Pull request pane's search control, or `Browse pull requests…` in its no-pull-request state
- **THEN** the switcher opens with this repository's pull requests in view (in a Hub, its group's list expanded; on a desktop, focus in its search field)
- **AND** the worktree menu has no `From a pull request…` item: the Pull requests list replaces it

#### Scenario: Arrow keys from the search field
- **WHEN** the search field is empty, no row is active, and the user presses ArrowUp (or ArrowDown)
- **THEN** the last row (or the first) of the switcher's lists becomes active, and further presses move one row, wrapping at both ends; in a Hub each repository's `Pull requests` expander is a row of its own (an option that says whether it is expanded), and Enter on it expands or collapses it in place

#### Scenario: Finding a merged or closed pull request by number
- **WHEN** the user types `#642` or pastes the pull request's URL, and #642 is merged
- **THEN** the switcher says #642 is merged, so it isn't in the open list, after looking it up in any state, and shows it as the one result, whose row views it here

#### Scenario: Typing a number looks it up once
- **WHEN** the user types `6`, `3`, `0` (looking for #630, which isn't open)
- **THEN** nothing is looked up and nothing says "not found" while an open pull request matches what is typed, or until typing pauses (about 400ms) or Enter is pressed; then #630 alone is looked up

#### Scenario: A number or URL naming an open pull request
- **WHEN** the user types `642` or pastes #642's URL, and #642 is open
- **THEN** #642's row is the active row, and Enter acts on it
- **AND** in a Hub, a pasted URL naming an open pull request in another repository's list already read makes that group's row the active row, and Enter opens its choice

#### Scenario: A URL for another repository
- **WHEN** the user pastes `https://github.com/someone/else/pull/642` in a workspace of `octo-org/uatu`
- **THEN** the switcher says `This link is for someone/else, not octo-org/uatu.`, looks nothing up and offers no action; hosts, owners and names compare case-insensitively

#### Scenario: A number that doesn't exist
- **WHEN** the user types `#99999` and GitHub has no such pull request
- **THEN** one sentence says `There's no pull request #99999 in octo-org/uatu.`

#### Scenario: Listing without a credential
- **WHEN** the user opens the switcher while GitHub isn't connected for the workspace
- **THEN** Pull requests is one line of guidance with `Open Hub Settings → Credentials` (outside a Hub, the `gh auth login` step; in a Hub's group, `GitHub isn't connected` with a `Connect in Settings ↗` row), and no pull request rows

### Requirement: Each repository's pull requests are listed under its Checkouts group
In a Hub, unless the session said GitHub is off, the switcher SHALL list each checked-out repository's open pull requests under its Checkouts group, collapsed until expanded and read then through a running checkout of it. Another repository's list SHALL show only a fresh answer from its current checkout in the current opening; any other answer SHALL show its reason and nothing from that list. A workspace in no repository family SHALL keep its own list in the Pull requests section.

#### Scenario: Every repository's pull requests start collapsed
- **WHEN** the user opens the switcher in a Hub whose checkouts span the repositories `atlas` and `beacon`
- **THEN** each repository's group ends with a `Pull requests` expander, collapsed: atlas's (the current one, whose list the session reads as the dialog opens) says `6 open`, beacon's no count until it is read
- **AND** each time the switcher opens they are collapsed again, and beacon's says no count until it is expanded and read again in that opening; an expanded group shows the first three and `Show all n`

#### Scenario: Another repository's pull requests come from its own checkout
- **WHEN** the user expands beacon's `Pull requests` from atlas
- **THEN** the list is read then, not before, through the Hub from a running checkout of beacon (its main checkout while it runs, else the first running one), with that checkout's own GitHub credential, and the expander says `4 open`
- **AND** the Hub itself makes no GitHub call

#### Scenario: A repository with no running checkout
- **WHEN** no checkout of beacon runs and the user expands its `Pull requests`
- **THEN** the group says `No checkout of beacon is running.` and offers `Start beacon to list its pull requests`, which starts beacon's main checkout without leaving the page; once the Hub says it runs, the list is read and shown

#### Scenario: Another repository's list that is not a fresh answer
- **WHEN** reading beacon's list fails in this opening (no answer, a timeout, GitHub unreachable, the rate limit, a credential or access refusal, not on GitHub)
- **THEN** beacon's group says why and lists no pull requests, not even those read in an earlier opening; no checkout row is named by a pull request from beacon's list, and a search finds nothing by them
- **AND** a credential refusal offers Connect in Settings; an access refusal (forbidden, or an organization's single sign-on not authorized for the credential) says GitHub's reason with Retry; any other failure says its reason with Retry

#### Scenario: A stale list from another repository's checkout
- **WHEN** beacon's checkout is rate-limited or can't reach GitHub and answers the last list it read, marked stale
- **THEN** beacon's group says `Rate-limited · as of 14:02` (or `GitHub unreachable · as of 14:02`) with Retry, and lists none of that list's pull requests, checkout row names or search matches
- **AND** Retry asks beacon's checkout for a manual refresh first, as the current repository's Retry does, then reads the list, so it is asked of GitHub again past that checkout's cache and rate-limit gate, not answered from them
- **AND** the current repository's own list keeps showing its last list as stale with Retry

#### Scenario: An answer from an earlier opening or source
- **WHEN** a read of beacon's list from an earlier opening of the switcher, or through a checkout that is no longer beacon's source, answers after the switcher reads it again
- **THEN** that answer is dropped, and beacon's group shows only the answer read in this opening through its current source

#### Scenario: The checkout a list comes through changes
- **WHEN** beacon's list was read through its main checkout and then the main checkout stops while a worktree of beacon runs, or no checkout of beacon runs and the user starts one
- **THEN** the list and its count are read again through the checkout that now runs, the one View goes to, also within the same opening of the switcher, and again when the main checkout runs once more
- **AND** with beacon's #208 choice open meanwhile, View goes to the checkout that runs now, or, with none running, back to the lists, where beacon's group offers Start

#### Scenario: GitHub off in a plain folder
- **WHEN** the Hub's sessions run with GitHub off and the current workspace is a plain folder (no Git repository, so no summary to say GitHub is off)
- **THEN** no repository group shows a `Pull requests` expander and no filter shows

#### Scenario: A workspace outside any repository family
- **WHEN** the current workspace is a folder inside a repository registered on its own (its session reads that repository's pull requests, but the Hub groups it with no repository), or a plain folder
- **THEN** every repository group still ends with its `Pull requests` expander, read through that repository's own checkout
- **AND** the folder inside a repository shows its session's own list in the Pull requests section beside the groups, which the Pull request pane's Browse opens the switcher at; a plain folder has no such section, and the filter sits in Checkouts' heading
- **AND** when the folder inside a repository has no GitHub credential, its section says so and the filter the groups share stays, in Checkouts' heading, searching too

#### Scenario: Viewing or checking out another repository's pull request
- **WHEN** the user chooses beacon's #208 from atlas
- **THEN** the choice offers `View in beacon` and `Check out as a worktree…`, whose new folder is `in beacon`: View goes to beacon's running checkout on `?pr=208`, and Check out creates the worktree from beacon's main checkout with the remote beacon's list named when #208 was chosen (a list that names none means `origin`), captured at that choice and reused if beacon's checkout stops or changes before Create or on Retry, whether Retry is pressed on the failed row or on the choice reopened from a list read since
- **AND** on touch, View lands with that page's Preview tab in front, whatever tab beacon's page last had; a reload there keeps the tab the reader is on
- **AND** a pull request already checked out in beacon offers Go to its worktree first
- **AND** with comments pending in the reviewer's review of #208 and no worktree of it, the same choice is offered (it never goes straight to View): View is first, focused, and says `✎ 1 pending in your review: finish it there`

#### Scenario: Searching across the repositories' lists
- **WHEN** the user types in the switcher's search
- **THEN** every list already read (another repository's: a fresh answer in this opening) shows its matching pull requests, expanded or not, and no list is read for a search; a repository whose name matches keeps its expander, so its list can be expanded and read from there

### Requirement: The pull request view renders the description and conversation
The pull request view SHALL render the description and the conversation in time order: comments, submitted reviews with their bodies, and review threads with their file path, resolved and outdated flags, and replies. All GitHub-authored Markdown SHALL be rendered with the same sanitizer used for documents. Large conversations SHALL be bounded with a link to GitHub.

#### Scenario: Opening the pull request view
- **WHEN** the user opens the detected pull request from its summary
- **THEN** the view shows the title, state, description, and conversation

#### Scenario: A review thread's summary
- **WHEN** a review in Conversation lists its threads
- **THEN** each says its file, its line, Resolved or Unresolved and its reply count (`1 reply`, `2 replies`); a thread with only its first comment says no count at all, never `0 replies`
- **AND** quoted lines distinguish additions, deletions and unchanged context using the diff hunk, not just the side of the thread

#### Scenario: Hostile Markdown in a comment
- **WHEN** a comment contains `<script>`, an `onerror` attribute, or a `javascript:` link
- **THEN** the rendered comment contains none of them and no script runs

#### Scenario: Links leave the app
- **WHEN** the user clicks a link inside a pull request description
- **THEN** it opens in a new browser tab, as preview links do

#### Scenario: Long conversation
- **WHEN** a pull request has more conversation items than the bound
- **THEN** the view shows the most recent items and a link to the full conversation on GitHub

#### Scenario: GitHub leaves part of the answer out
- **WHEN** GitHub's answer skips timeline entries, holds more threads or changed files than were read, or refuses a section (the checks, the threads, the files) while the rest answers
- **THEN** Conversation says what it lacks, for example `2 more timeline entries on GitHub.`, and Files changed what its files and threads lack, each with **Open on GitHub ↗**

#### Scenario: The parts read apart on a phone
- **WHEN** the pull request view is shown at phone width (390px), in the light or the dark theme
- **THEN** the pull request's facts, the description, each review and comment, the merge box and the composer are each set apart: a full-width band with a tinted header strip (author · action · time) or tinted surface, hairlines above and below, and the same gap between parts, with no width given to side borders
- **AND** review threads are tinted cards, and all their text keeps at least 4.5:1 contrast
- **AND** `View in diff →` on a thread summary and the ready state's `Merge on GitHub ↗` keep at least 4.5:1 contrast in light and dark themes
- **AND** the state badges' white text (`Open`, `Merged`, `Closed`, `Draft`) and the green `+N` addition counts, file headers included, keep at least 4.5:1 contrast in light and dark themes

### Requirement: The pull request view is addressable by URL
The pull request view SHALL have a same-origin URL naming the pull request number (`?pr=<n>`), and the repository only when it is not the workspace's first Git repository. URLs that name the repository SHALL keep working. Direct arrival, refresh, and browser Back/Forward SHALL restore it, and an unresolvable URL SHALL show why the pull request is unavailable rather than an unrelated document.

#### Scenario: A pull request of another of the workspace's repositories
- **WHEN** the workspace has two Git repositories and a URL names the second with `?repository=<id>&pr=12`
- **THEN** that repository becomes the page's pull request repository, as the switcher's repository selector makes it, and #12 is read from it

#### Scenario: Direct arrival and refresh
- **WHEN** a user opens or refreshes a URL naming pull request #42 of a repository the workspace can read
- **THEN** the pull request view for #42 is shown

#### Scenario: Direct arrival while the session is still reading Git
- **WHEN** a user opens `?pr=642` just after the workspace started, before its Git data is collected
- **THEN** the preview says it is reading the repository, and the pull request view for #642 opens once the repository is known, never the default document in between; with no Git repository after all, the notice below is shown

#### Scenario: A short URL
- **WHEN** a user opens `?pr=642` in a workspace whose Git repository has pull request #642
- **THEN** the pull request view for #642 is shown, and the view's own links and history entries use `?pr=642` without the repository's path

#### Scenario: A number that names nothing
- **WHEN** a user opens `?pr=abc`, or `?pr=642` in a workspace without a Git repository
- **THEN** a notice says why no pull request can be shown, over the workspace's default view

#### Scenario: Back and Forward
- **WHEN** a user opens a document, then a pull request view, then presses Back and then Forward
- **THEN** Back restores the document with its tree selection and Forward restores the pull request view

#### Scenario: Pull request cannot be loaded
- **WHEN** the URL names an unknown repository, a pull request that does not exist, or a repository whose GitHub status is not ready
- **THEN** the view explains why the pull request is unavailable and the sidebar remains usable
- **AND** the preview is the explanation (GitHub's reason, Retry and Browse pull requests…); the Pull request pane keeps one line, `Couldn't read #999 · the preview says why`, with the sidebar's one Retry, and the Files pane's scope bar says `Couldn't read #999` with no message below it, no file count and no Changed / All files switch until the pull request reads
- **AND** when GitHub answers that the repository has no such pull request (a 404 the session marks `state: "missing"`), nothing offers Retry: the preview's card is `No such pull request` with GitHub's reason and Browse pull requests…, its path line ends `not found`, the pane's line reads `No pull request #999 · the preview says why` and the scope bar `No pull request #999`; a failure that may pass (GitHub unreachable, a 5xx, or a 404 for a repository that isn't found or isn't visible to the credential) keeps Retry and never says the pull request doesn't exist

#### Scenario: A viewed pull request without a credential
- **WHEN** GitHub isn't connected and the user opens `?pr=639`
- **THEN** the header still names `Pull request #639` (`#639 · <owner>/<repo> · GitHub not connected`), the main card gives the full guidance to connect GitHub, and the Pull request pane says it in one short line with a link to connect, so the message is said once

#### Scenario: The credential goes while a pull request is viewed
- **WHEN** #639 is viewed and GitHub stops answering about the branch (the credential is gone), after it had said which pull request is the branch's own
- **THEN** #639 stays viewed: the sidebar keeps the Viewing line, `#639` in the Pull request pane's header and the `PR #639 files` scope, as the preview keeps #639, until the branch or the repository changes

#### Scenario: A thread's place survives reload and Back / Forward
- **WHEN** the reviewer chooses `View in diff →` on a thread in Conversation, then reloads, or goes Back to Conversation and Forward again
- **THEN** the URL names the thread (`?pr=642&tab=files&thread=<id>`), and each time Files changed opens scrolled to that thread with focus on it, clear of the pinned header
- **AND** that holds wherever the thread is: deep in a long file whose diff waits for Load diff, or on a context line of a file far down a large pull request whose diff has not rendered yet; the thread's file renders (loaded if large), the card is centred and focused once it exists, and stays there while the diffs around it render, until the reader scrolls, taps, clicks or types
- **AND** a Jump to file choice updates the URL's `file=` in place, so a reload lands on that file

#### Scenario: Another pull request in the repository
- **WHEN** the URL names a pull request other than the checked-out branch's
- **THEN** it is shown with its full review: conversation comments, and inline comments and replies on its Files changed, which renders GitHub's own diff of that pull request rather than this checkout
- **AND** when served by a Hub, an offer to open it in its own worktree

### Requirement: A viewed pull request is what Files and Preview show
Choosing **View here** for a pull request SHALL make it what Files and Preview show without fetching or checking anything out: the Pull request pane and the pull request view SHALL show it, and the Files pane SHALL list its changed files as a tree with review marks and line counts. The terminal and agent stay on the checkout. Viewing SHALL be page-local and restored by the pull request view's URL, and one control, **← Back to `<branch>`**, SHALL return Files and Preview to the checkout.

#### Scenario: Viewing another pull request
- **WHEN** the user views pull request #639 while `feat/view-pr` (#642) is checked out
- **THEN** the Pull request pane shows #639's summary, with no note of its own
- **AND** the Files pane's heading reads `PR #639 files`, and it lists #639's changed files under a scope bar holding `PR #639` and, on touch, #639's title in up to two lines (on a desktop one row beside Changed | All files holding `PR #639` alone, the title in its tooltip, since the preview's header names it whole; with no `Mocked` chip, which the pane and the preview carry) in place of the workspace tree
- **AND** Change Overview's label reads `⎇ feat/view-pr`, its tooltip saying it describes the local branch, not #639; short of room the label shortens before the pane's title
- **AND** the same label, reading `Local branch`, marks Change Overview whenever its comparison isn't the shown pull request's diff: uncommitted changes, a checked-out commit other than the pull request's head, or Since last commit

#### Scenario: Change Overview gives way while another pull request is viewed
- **WHEN** the user views #639 on a desktop, having never folded or unfolded Change Overview while viewing a pull request
- **THEN** Change Overview is folded to its header and its room goes to the Files pane's list of #639's files
- **AND** a fold or unfold of Change Overview made while viewing is kept for later viewing on that device, across reloads, without changing how Change Overview is shown when nothing is viewed

#### Scenario: The Files options act on the workspace tree only
- **WHEN** a viewed pull request's files are shown in the Files pane
- **THEN** the Files options (ignored files, file types) and the tree's filters are hidden, so nothing changes the workspace tree out of sight, and they are back with the workspace tree

#### Scenario: A changed file's row is named with its marks
- **WHEN** the scope's row for `docs/terminal.md` shows one open thread and its line counts
- **THEN** its accessible name says them too: `terminal.md, 1 open thread, 16 added, 1 deleted lines` (and pending comments when there are any)
- **AND** the marks keep their width at the row's end: a long name such as `terminal-links.adoc` ends in an ellipsis before them, and no mark is cut

#### Scenario: One file order everywhere
- **WHEN** a pull request changes `README.md`, `docs/pr-review.md` and `docs/hub.md`
- **THEN** the Files pane's pull request scope, Files changed and its Jump to file list all show `docs/hub.md`, `docs/pr-review.md`, then `README.md`: tree order, folders before files at every level, then by name

#### Scenario: Opening a file from the pull request scope
- **WHEN** the user picks a file in the Files pane's pull request scope
- **THEN** the pull request file view opens on that file (`?pr=639&path=<path>`) in the shared view mode: Rendered or Source to read it, or Diff, which is that file's review diff with its threads and the composer
- **AND** the file's row is the scope's selected row

#### Scenario: Returning to the checked-out branch
- **WHEN** the user chooses `← Back to feat/view-pr`
- **THEN** the pane shows the branch's pull request (or its no-pull-request state), the Files pane shows the workspace tree, and a preview of the viewed pull request gives way to the location the reader was at when they chose View here (`docs/hub.md` when View here was chosen there), as a new history entry
- **AND** that location is kept in the page's memory only: choosing View here sets it, unless a pull request is already viewed (View here on #631 while viewing #639 keeps the location #639 was chosen from, so the second one's `← Back` returns there too); `← Back`, or opening the branch's own pull request, clears it; following an in-page link in a viewed pull request's file (a table of contents) leaves it as it is
- **AND** when the page doesn't know it (the viewed pull request was opened by URL, the page was reloaded, or the browser's Back returned to the viewed pull request after `← Back` cleared it), the preview gives way to the branch's own pull request, else the workspace's default document: browser history doesn't carry the location

#### Scenario: Touch mode
- **WHEN** the user views a pull request on a touch device
- **THEN** the Preview tab comes forward with the pull request's conversation, the Files tab lists its files one tap away, and picking a file there brings the Preview tab back with that file in the file view

#### Scenario: One way back
- **WHEN** a viewed pull request is shown
- **THEN** the only notice is the Viewing strip, `Viewing #639` with `← Back to feat/view-pr`: at the top of the Files and Preview tabs on touch, and on a desktop the switcher chip's second line (the preview shows the strip only while the sidebar is collapsed)
- **AND** the Pull request pane, the Files scope bar and the preview header carry no Picked note, chip or Back of their own

#### Scenario: The Viewing strip on an iPhone Duo
- **WHEN** a viewed pull request is shown in touch mode on an iPhone Duo's displays
- **THEN** unfolded in portrait the Preview's strip is its first row, in the band beside the status cluster, and keeps the cluster's width free on the right as the preview header does, so `← Back` is never under the clock or the ring
- **AND** folded, the Files tab's strip runs across the Files surface's own padding and ends at the usable edge, beside the tab rail, as the panes below it do
- **AND** with the split view on, the strip shows once, in Preview's pane (beside whichever surface is active), and Files keeps none of its own

#### Scenario: Leaving a pull request view for the Hub
- **WHEN** the reader views pull request #1 "Refresh the guide" on Files changed in workspace `uatu-pr-sandbox` under a Hub and activates the switcher footer's `Hub dashboard`
- **THEN** the Hub's Back control reads `uatu-pr-sandbox · #1 Refresh the guide` (`#1` alone while the title is not yet loaded) and returns to `/s/uatu-pr-sandbox/?pr=1&tab=files`

#### Scenario: Focus after viewing a pull request
- **WHEN** the user views a pull request from the switcher, including from a simulated worktree's result, or opens one from the pane while the preview is out of sight (a narrow window stacking the sidebar above the preview, or touch mode's Files tab)
- **THEN** the preview comes into view and its heading takes focus

### Requirement: A pull request's file opens at its head in the preview
The pull request view SHALL have a file view (`?pr=<n>&path=<path>[&rev=base]`) showing one file in the document Rendered / Source / Diff chooser and preference. Rendered and Source SHALL show the file at the pull request's head, read from Git and rendered by the document pipeline, never the checkout's file. Diff SHALL be that file's review diff, the only place to comment. A head that isn't local SHALL be fetched only after the reviewer agrees.

#### Scenario: A refresh replaces a comparison while a line comment is open
- **WHEN** the head or base commit changes while a reviewer has a line draft in Files changed or the file's Diff
- **THEN** the view shows the new comparison, keeps the old draft for copying and does not attach it to the new comparison, even if the same line number still exists
- **AND** a new line comment names the commits of the diff the reviewer saw; an intervening change detected by the session refuses the write

#### Scenario: Base of a renamed file
- **WHEN** a pull request moves `old/guide.md` to `new/guide.md` and the reviewer chooses Base
- **THEN** the file and its relative links resolve under `old/` at the base commit while the selection and URL keep `new/guide.md`

#### Scenario: HTML in a pull request
- **WHEN** the reviewer opens an HTML file in a pull request
- **THEN** the preview offers Source and, for a changed file, Diff, never a rendered page or an executable frame

#### Scenario: Reading a changed document rendered
- **WHEN** the reviewer opens `docs/terminal.md` of #639 in Rendered
- **THEN** the preview shows it rendered at #639's head with the document preview's machinery: the metadata card, Mermaid diagrams, the outline, Find, text size, and Side by side / Stacked (in File details, ⋯)
- **AND** the tabs row adds the file as a crumb tab after Conversation and Files changed (on a desktop wide enough, `docs/terminal.md` with the directory muted and cut first; touch and a narrow preview name the file only), with ‹ n of m › (the counter, `2 of 4 ▾`, is the file view's one Jump to file) and the review button
- **AND** on desktop the title keeps a readable width on its own line, and the repository name breaks only between words
- **AND** on desktop the pull request header keeps one arrangement on Conversation, Files changed and the file view in Rendered, Source and Diff, from file to file and while a review is pending: the title on its own line, and under it one controls row with the tabs (and the file's crumb) at its start and, from its end, Open on GitHub, the review button, then Jump to file or ‹ n of m ›, then Rendered's Copy and Outline; so the tabs, the review button, ↗ and the file steps never move when Copy and Outline, Jump to file or the crumb come and go; the row never wraps, even beside Chat (the crumb shortens, the review button's words give way); in the file bar the view chooser is the last control before File details, whose place is kept, so Wrap and Head / Base never move it either; the tabs and segmented controls use the UI font, as the buttons beside them do
- **AND** on a wide desktop the file bar shows everything but Single / Side by side / Stacked, which File details (⋯) holds there as on touch, so a stored split layout stays changeable; where there is no layout to choose (Diff, an image) ⋯ keeps its place out of reach
- **AND** a facts line says `at c0ffee1 (PR head) · 439 B` beside the view chooser

#### Scenario: Relative images and links resolve at the pull request's head
- **WHEN** the rendered file embeds `./images/reflow.svg` and links to `hub.md`
- **THEN** the image is the blob at #639's head, served by the session's blob route (`pr-blob/<repoKey>/<n>/<oid>/<path>`) with no HTML rewriting
- **AND** activating the link opens `docs/hub.md`'s file view at the same commit, not the checkout's `docs/hub.md`

#### Scenario: The blob route serves only the pull request's commits, never as a page
- **WHEN** anything requests a blob
- **THEN** it answers only for the pull request's current head or base commit and a known repository, refuses parent segments and VCS metadata, never answers `text/html`, and sends `X-Content-Type-Options: nosniff`, `Content-Security-Policy: sandbox; default-src 'none'` and an immutable private cache lifetime
- **AND** an SVG from a pull request loads only as an image

#### Scenario: The view mode carries over
- **WHEN** the reviewer reads `docs/terminal.md` in Source and steps to the next file
- **THEN** the next file opens in Source too; a file without that mode (a TypeScript file has no Rendered; an unchanged file has no Diff) shows its first mode without changing the preference
- **AND** a row of the Files pane's pull request scope opens in the preference as well, not always in Diff

#### Scenario: Threads beside Rendered and Source
- **WHEN** the file has review threads and is shown in Rendered or Source
- **THEN** a bar above it says `1 thread on this file`, with the first thread's author, line and an excerpt, and **Show in Diff**, which switches to Diff and focuses that thread
- **AND** on Base the bar says `1 thread on the PR head`, with no line or excerpt (the threads are on the head's lines, which the base may not have), and marks no lines
- **AND** Source marks each line holding a current thread (a current thread's line is a head line, so the mark is exact), and a pending comment of the reviewer's only on the commit its review was started at; when the head has moved past the content shown, the new head's threads and pending comments mark nothing until the file is read again; a marked line stays text whose code is what a screen reader reads: it takes focus, carries the description `1 review thread on line 3: Enter shows it in Diff`, and a click (one that selects no text), Enter or Space opens its thread in Diff like Rendered's marker
- **AND** a pending comment of the reviewer's that starts a thread is marked the same way at its line, with a dashed ✎ mark (`1 pending comment of yours on line 5: Show in Diff`), opening that comment in Diff; Rendered's marker for a block holding both counts both (`1 review thread and 1 pending comment of yours on lines 3, 5`)
- **AND** neither Rendered nor Source offers a composer

#### Scenario: Thread markers beside rendered blocks
- **WHEN** a Markdown or AsciiDoc file with a current thread on line 3 is shown in Rendered
- **THEN** the rendered block that holds line 3 (the last block starting at or before it) has a bar and a 💬 marker beside it, named `1 review thread on line 3: Show in Diff`, which opens the thread in Diff; the marker adds no text to the document
- **AND** block lines come from the renderer (`data-source-line`, digits only), never from the author: an author-written attribute or a lookalike comment or role is dropped, and the sanitizer is otherwise unchanged

#### Scenario: Stepping through the files
- **WHEN** the reviewer activates › on `docs/terminal.md` of #639
- **THEN** the next changed file in tree order opens, the counter reads `3 of 4`, the mode stays, focus stays on ›, and each step is a history entry; at either end the step is disabled and focus moves to the other one
- **AND** the counter opens Jump to file, whose pick opens that file's view

#### Scenario: Viewing a file from Files changed
- **WHEN** the reviewer activates View file on a Files changed header
- **THEN** that file's view opens, in Rendered for a document and Source otherwise when the preference was Diff

#### Scenario: Direct arrival, reload, Back and Forward
- **WHEN** the reviewer reloads `?pr=639&path=docs/terminal.md`, or goes Back and Forward between files, or from a file to Files changed
- **THEN** the same file, revision and tab are shown again, and Conversation and Files changed keep their drafts while a file is open
- **AND** on touch, a fresh load of such a link brings the Preview tab forward, showing the file, whichever tab was used last, also when the link waits for the session's Git data before it opens; a reload keeps the tab the reader was on

#### Scenario: GitHub answers again
- **WHEN** the file view shows `?pr=639&path=docs/terminal.md`, GitHub stops answering or the credential goes (the view gives way to a card), and GitHub then answers again
- **THEN** the file view returns to `docs/terminal.md`, so the preview, the URL and the Files pane's selected row agree; a reader who chose Conversation or Files changed meanwhile stays there

#### Scenario: Only the reviewed repository's files have review marks
- **WHEN** a workspace has `widgets/README.md` and `docs/README.md` in different repositories and only the former has a thread
- **THEN** only the `widgets` file carries that thread's mark

#### Scenario: Another client has already seen a newer head
- **WHEN** All files receives a tree at a different head than the displayed detail
- **THEN** the page refreshes its detail and reconciles the tree with the new head instead of repeatedly requesting the same tree

#### Scenario: Every file at the head
- **WHEN** the reviewer chooses All files in the Files pane's pull request scope
- **THEN** the scope lists every path at #639's head (`git ls-tree`), with only the changed files' folders open and the changed files keeping their marks; the list stops at 50,000 paths
- **AND** only the exposure deny list (VCS metadata, OS litter) is applied, not the workspace's `.uatu.json` ignore rules, which describe the working tree, not the pull request
- **AND** an unchanged file opens in the file view without Diff, its facts saying it is not changed

#### Scenario: The file at the base
- **WHEN** the reviewer chooses Base on a file the pull request modifies
- **THEN** the URL adds `rev=base` and the file is shown at the pull request's base commit, the facts naming the base branch; a deleted file shows its base, an added one has no Base
- **AND** on a desktop the crumb tab carries a `Base` badge (named `File docs/terminal.md at the base`) and the chosen Base segment takes the attention colour, so the base is as plain as a phone's Base ×

#### Scenario: The base moves while the file is open
- **WHEN** a file is shown at Base and a refresh reports a new base but the same head
- **THEN** the old contents keep their original commit and branch label with a Reload action until the new contents are shown

#### Scenario: Binary and large files
- **WHEN** the file is an image, another binary, larger than 1 MB, or a Git LFS pointer
- **THEN** an image shows from the blob route; another binary or a large file says why it isn't shown, with Open on GitHub ↗; an LFS pointer shows as its pointer text with a note, and no LFS fetch runs
- **AND** an image stored in Git LFS shows that same pointer text and note, not a broken image

#### Scenario: The head isn't fetched yet
- **WHEN** the reviewer opens a file of #639 and #639's head commit is not local
- **THEN** a card says uatu needs #639's head, that it fetches it into the private ref `refs/uatu/pull/639/head`, and that the branch, the files and the index stay as they are, with **Fetch #639's head**, Review the diff instead, and Open on GitHub ↗
- **AND** nothing is fetched until the reviewer activates Fetch; then the file is shown
- **AND** All files says the same, with the same Fetch

#### Scenario: The head can't be fetched
- **WHEN** the fetch fails, for example a private repository with a GitHub credential but no Git credential for the remote
- **THEN** the card says it couldn't fetch and why, and points to Open on GitHub ↗; uatu does not fall back to GitHub's contents API
- **AND** the browser allows the session's full Git fetch timeout plus time for the surrounding reads, so a slow fetch can report its own result

#### Scenario: The checked-out branch's own pull request
- **WHEN** the reviewer opens a file of the checked-out branch's own pull request at its head
- **THEN** the head is local without a fetch, and the facts line compares the file with the checkout: `Same as your checkout` with **Open in workspace**, which opens the live document, or that the checkout differs (`local edits` or `checkout at <sha>`) with Open your copy
- **AND** the pull request's head stays on screen: local edits never show in the file view, and the file view never replaces the workspace document

#### Scenario: The pull request moves on
- **WHEN** the summary's head commit moves past the commit a shown file was read at
- **THEN** the facts line says the pull request has new commits, with Reload; nothing is re-read silently

#### Scenario: Touch
- **WHEN** the file view is shown on a touch device
- **THEN** it is the Preview tab, with the Viewing strip unchanged above it; the title row reads `#639 docs/terminal.md`, the directory over the file's name, which stays whole, and its `#639` opens Conversation in one tap; the pinned row holds `‹ Files`, ‹ n/m › and Review; every control is at least 44px
- **AND** under it one row holds the chooser (and Wrap), the threads' count (`💬1`, named `Show in Diff (1 thread on this file)`, opening them in Diff) and **File details**, so on a 390×844 phone the document starts within 220px of the top; with two-digit counts (11 threads, 10 pending) the page never scrolls sideways, the file's name stays whole and File details stays on that row
- **AND** File details unfolds the facts line, Head / Base, the threads bar and the layout chooser, and stays unfolded from file to file until folded again; a notice that asks for something (new commits, with Reload) shows folded too
- **AND** on a phone the threads bar keeps its counts short (`11 threads · 10 pending on this file`), inside its border, and is named by what it shows
- **AND** while the base is shown, folded, a **Base ×** badge stays on that row beside the chooser, so the reader never takes the old file for the proposed one; it is a 44px button that goes back to the head in one tap, and it takes the threads' count's place (the threads are the head's; File details still shows them), so File details stays on the row; the document still starts within 220px
- **AND** a file the pull request deletes, shown at its base because it has no head, gets a plain `Base` badge that is not a button and offers no way to the head
- **AND** Rendered is the reading mode and Diff the commenting mode, with no new gestures
- **AND** a Source line holding a thread takes a tap anywhere in a 44px band around it, though the line is no taller than its neighbours; of two marked lines side by side, each takes every tap within its own bounds

#### Scenario: A narrow desktop preview
- **WHEN** the file view is shown on a desktop whose preview is narrower than 760px, for example 664px beside an open Chat panel in a 1440×900 window
- **THEN** the bar folds as on touch, to the chooser, the threads' count and File details (the Base badge in the count's place on the base), and the header drops its eyebrow and reads `Files` for Files changed, so the title, the tabs row with ‹ n of m › and Review, and the document's heading all fit in the top third of the window

#### Scenario: Follow leaves it alone
- **WHEN** a workspace file changes while a file view is shown
- **THEN** Follow does not replace it: the file view is a pull request preview

#### Scenario: Not enabled
- **WHEN** the session serves no GitHub data
- **THEN** the file, tree, blob and fetch routes answer 404, and no file view control is shown
- **AND** loading the page makes no failed request: the availability and summary routes, which a page asks on its own, answer `{ enabled: false }`

### Requirement: Only another pull request counts as viewed, and the list is always at hand
Only a pull request other than the checked-out branch's own SHALL count as viewed. The Pull request pane SHALL offer a way to the repository's pull requests whatever it shows.

#### Scenario: The branch's own pull request is never viewed
- **WHEN** the pull request view shows #642, whose head is the checked-out branch, and GitHub later reports no pull request for the branch
- **THEN** #642 is not labelled as viewed
- **AND** the view says GitHub links no pull request to the branch and #642 is shown only because the address names it

#### Scenario: Browsing from any state
- **WHEN** the Pull request pane shows the branch's pull request, a viewed one, or the branch's no-pull-request state
- **THEN** its header's search control opens the switcher at Pull requests
