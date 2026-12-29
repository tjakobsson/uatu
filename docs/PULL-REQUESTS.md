# GitHub pull requests

uatu shows the GitHub pull request of the branch you have checked out, and any
other open pull request of the repository, beside your files. You can read the
conversation, review Files changed, open a changed file in Rendered, Source or
Diff, comment on lines and finish a review. Merging stays on GitHub.

- **Pull request pane**: the branch's pull request, its checks, the first thing
  blocking a merge, **Review** or **Finish review (n)**, and a link to GitHub.
- **Pull request view** (`?pr=<n>`): **Conversation** and **Files changed**.
  **View file** on a file in Files changed opens the file view, where you can
  step through the changed files with ‹ and ›. A number GitHub has no pull
  request for says **No such pull request**, without Retry; a failure that
  may pass, including a repository your credential can't see, keeps Retry.
- **Workspace switcher → Pull requests**: the repository's open pull requests.
  **View here** shows one in this workspace: the Files pane lists its files,
  and on a desktop Change Overview, which describes your checkout, folds to
  make room (unfold it and it stays unfolded while you view pull requests).
  The Viewing strip's **← Back** returns to the page you were on when you
  chose View here (viewing another pull request from there keeps that
  page). The page remembers it only until you go back or reload: after a
  reload, or when the browser's Back brings you to the pull request again,
  **← Back** shows your branch's own pull request instead.
  **Check out as a worktree…** gives it
  its own checkout (see [Check out a pull request](./WORKTREES.md#check-out-a-pull-request)).
  The list shows up to 100. When GitHub has more open pull requests, it ends with
  **n more on GitHub ↗**.
  In a Hub, each repository you have checked out lists its pull requests under
  its group in Checkouts, collapsed until you expand it, from any workspace,
  a plain folder included. Another repository's
  list is read from a running checkout of it, with that checkout's GitHub
  credential; when none runs, the group offers to start one. It is read
  again each time you open the switcher and expand it, and shows only what
  that checkout answered then. When the checkout can't give a fresh list
  (it is rate-limited or can't reach GitHub, GitHub refuses its credential or
  its access to the repository, or it doesn't answer), the group lists no
  pull requests (nor names a checkout row or a search match by one) and says
  why: the time of its last list and Retry, which asks GitHub again through
  that checkout; **Connect in Settings ↗** for a refused credential; or
  GitHub's reason with Retry, for example after you authorize single sign-on. Its pull requests
  offer **View in <repository>** (that checkout, on the pull request, with
  Preview in front on a phone) and
  **Check out as a worktree…**, which makes the new folder in that
  repository, fetching from the remote its list named when you chose the pull
  request, even if that checkout stops before you confirm. Both are offered
  even when your review there has pending comments; View then says how many.
  A workspace that is a folder inside a repository, registered on
  its own, keeps its own pull requests in the Pull requests section beside
  the groups. With GitHub off (`UATU_GITHUB=off`), no group lists pull
  requests. Search filters the lists
  already shown; it doesn't read a repository's list for you; pasting the URL
  of a pull request in one of them selects its row, so Enter opens it.

## Connect GitHub

uatu talks to GitHub only through the GitHub CLI, `gh` 2.0 or newer, using
`gh api`. It reads and writes with the credential `gh` uses in the workspace.
Repositories are recognized from their remotes: `gh repo set-default`'s choice
first, then `upstream`, then `origin`. Hosts are matched as follows:

- github.com and GitHub Enterprise Cloud with data residency (`*.ghe.com`) are
  recognized by name.
- A GitHub Enterprise Server host is recognized when it is the host of the
  workspace's Hub credential (`GH_HOST`), or when `gh auth status --hostname
  <host>` succeeds.
- Other hosts are not GitHub, and uatu runs no `gh` command for them.

**In a Hub** (the usual setup):

1. Open **Hub › Settings › Credentials**. Without a credential, the pull request
   view's **Open Hub Settings → Credentials** opens it.
2. Open **Add HTTPS or provider token**. Enter the **Provider host**:
   `github.com`, your `*.ghe.com` host, or your GitHub Enterprise Server host
   name. Add a token that can read the repository's pull requests. It also
   needs to write them if you will comment or review. Tick **GitHub CLI** under
   **Purpose**, and **HTTPS Git** too if the token should also fetch over HTTPS.
3. Under **Workspace assignments**, assign it to the workspace. Linked
   worktrees inherit the assignment from the workspace they were created from.
4. Restart the workspace if it shows **Restart required**.

The Hub gives the workspace's `gh` the token for that host. github.com and
`*.ghe.com` get it as `GH_TOKEN`. An Enterprise Server host gets it as
`GH_ENTERPRISE_TOKEN`, with `GH_HOST` naming the host.

**Outside a Hub** (a session started from source): sign in with `gh auth
login`, or `gh auth login --hostname <host>` for Enterprise Server, then restart
the session.

Until a credential works, the pull request view says **Connect GitHub to review
pull requests here** and names the same steps. The pane says **GitHub isn't
connected for this workspace**, and the switcher **GitHub isn't connected.**,
each with the way to connect.

### Sending, read only, or off

`UATU_GITHUB` is read once when a session starts. Set it on the Hub to apply
it to every workspace; it is the only setting.

Until the manual acceptance against real GitHub passes, sessions read pull
requests without sending anything by default. Set `UATU_GITHUB=full` to send
comments and reviews.

| Value | Effect |
|---|---|
| unset or `read` | Read only. Composers keep your drafts, and sending says: "Writes are off for this session: it reads GitHub only. Start it with UATU_GITHUB=full to send." This is a setting, not a pause: Review buttons carry no pause sign. |
| `full` | Read pull requests, and send comments and reviews. |
| `off` (or an unknown value) | No pull request surfaces at all. |

### When GitHub doesn't answer

Nothing asks GitHub on a timer. uatu reads again when one of these happens:

- the branch or HEAD changes;
- you open a pull request view;
- you come back to the page, at most every 15 seconds;
- you send something;
- you press Refresh or Retry. This also looks for a newly opened pull
  request when your local branch hasn't changed.

A rate limit stops requests to that host until it resets. When GitHub says
when that is, the pane and the pull request view show the time: the pane's
line reads `Rate-limited · sending paused until 14:32`, the pull request
view's banner says the limit resets `at 14:32, in 12 min`, and Finish review
opens read-only under `Sending is paused until 14:32.` Retry asks anyway.
While GitHub is unreachable or rate-limited, the last answer stays on screen
with the time it was read. Sending is paused, and your drafts are kept. A
session that only reads GitHub (`UATU_GITHUB=read`) has nothing to pause: its
pane line reads `Rate-limited · as of 14:02`, and Review still says writes are
off for the session.

GitHub sometimes answers with part of a pull request left out. That happens
when a long timeline is cut, when there are more threads or files than uatu
reads, or when a token can't read the checks. Conversation and Files changed
then say what is missing, for example **2 more timeline entries on GitHub**,
and link to the pull request.

## Files and bases come from your clone

A pull request's files are read from Git, never from GitHub's contents API.
For the branch's own pull request they are usually already in your clone.
For another pull request, the file view first shows **Get #n's files**.
**Fetch #n's head** fetches the pull request's head into a private ref,
`refs/uatu/pull/<n>/head`, with the workspace's Git credentials. Your branch,
files and index are not changed. uatu keeps at most 20 of these refs per
repository and prunes merged and closed pull requests' refs first. Without
a Git credential that can fetch, the card says so and offers **Open on
GitHub ↗**.

For a renamed file, **Base** reads its earlier name and directory while
the file tree and URL keep its new path. HTML files open as **Source**,
with **Diff** available for changed files. Unlike local HTML previews,
pull request files never run as pages.

For the branch's own pull request, the file view's facts line compares the
pull request head's file with yours. It says **Same as your checkout** with
**Open in workspace**, or how yours differs: `local edits`, or `checkout at
<commit>`. When the pull request gets new commits while a file is open, the
view says **#n has new commits since this file was read** and offers
**Reload**. When you're reading **Base**, the facts describe the version
on screen. If the base changes, reload to see the new version.

**Since base** in Change Overview measures from the pull request's base. The
README's [compare base](../README.md#configuration-uatujson) paragraph has the
full order.

## Comments and reviews

Line comments are written in **Files changed**, or in a file view's Diff.
If the head or base changes, the diff refreshes. Line drafts from the
earlier diff stay available to copy, but won't be sent automatically or
attached to a new line. Check the new diff and select the line again.
Rendered and Source show the file's threads without a composer:

- The bar above the file counts its threads and offers **Show in Diff**.
- Source marks each line that holds a thread; a click on the line, or Enter
  on it, opens the thread in Diff. On a touch device a tap up to 12px above
  or below the line counts too, so the target is 44px tall.
- Rendered Markdown and AsciiDoc mark the block that holds the line with a
  💬 marker beside it, which opens the thread in Diff.
- Your pending comments are marked the same way, with a dashed ✎ mark.
- On Base the bar says the threads are on the PR head and marks no lines:
  the base may not have them.

The first time Files changed or a file's Diff shows, a line under its
toolbar says how to comment (click a line number, or the keys). Its ×
folds it for good on that device; Files changed keeps a **?** that opens
it again.

On a large pull request Files changed lists every file at once but draws a
file's diff only as you scroll near it, so the page stays responsive with
hundreds of files. A diff of more than 400 lines shows without syntax
highlighting, and one of more than 1,200 lines waits behind **Load diff**, as
on GitHub. A thread link (**View in diff**, a `thread=` URL, **Show in Diff**)
draws its file first, loading a large one, and lands on the thread. Find
(⌘F) searches every file's diff, drawn or not, including those waiting for
**Load diff**; moving to a match draws its file and shows the match. In Files
changed find reads the code lines only, not the line numbers.

On a touch device a link to a file (`?pr=639&path=docs/terminal.md`) opens
on the Preview tab, showing the file; a reload keeps the tab you were on. The
file's `#n` in the title row opens Conversation in one
tap. The bar folds to one row so the file starts high: the
view chooser, the threads' count (💬 n, which opens them in Diff) and
**File details** (⋯), which shows the revision and Head / Base, the size,
the threads' summary and the layout chooser. While you read the base, a
**Base ×** badge takes the count's place on the folded row; tap it to go
back to the head. A file the pull request deletes has only its base, so its
badge reads just **Base**. With many comments the tabs row's button keeps its count
and drops words ("✎ 10 Finish"), so nothing runs off the screen. While
sending to GitHub is paused (rate-limited, unreachable), the tabs row's
Review and the Pull request pane's carry a pause sign that says why; a
paused Finish review opens the review dialog read-only, saying until when
sending waits, with nothing in it that can change your pending comments.
When sending resumes with it open, it reads your pending review again, so it
shows what GitHub would publish.
A desktop preview narrower than 760px (with Chat open beside it,
say) folds the bar the same way. A wider one shows the whole bar but keeps
Single / Side by side / Stacked in **File details** (⋯) too.

On a desktop the header keeps one arrangement on every tab: the title on
its line, then the tabs at the start of the controls row, and ↗, the review
button and the file steps (or Jump to file) at its end, where they stay as
you switch tabs and modes. On the base the file's tab carries a **Base**
badge. In a file's Diff, Unified / Split sits in the file's header, so the
code starts high.

A document's own Diff (your checkout, not the pull request) takes comments only
when it is provably GitHub's diff of that file. Otherwise it says why, and
lists the file's threads, outdated ones marked, each opening in Files changed:

| Reason | What the Diff says |
|---|---|
| Comparing against the last commit | This Diff compares against your last commit. Compare against the base to comment on #n here. |
| The base isn't GitHub's exact base commit | #n's exact base commit isn't here, so this Diff may not match GitHub's. Fetch its refs to compare against it. |
| HEAD isn't the pull request's head | Your checkout is at … , not #n's head …, so line numbers may differ from GitHub's. |
| The file has local changes | This file has local changes, which would move its line numbers on GitHub. |
| The diff is too large for the full renderer | This diff is too large to comment on inline. |

### Your pending review

Line comments and replies go into **your pending review on GitHub**. It is
GitHub's own draft review, not one uatu keeps. It survives reloads, shows on
other devices, and appears on github.com. A review you started on github.com
continues here.

- Each pending comment shows under its line as a card marked **Pending**,
  with Edit and Discard. Only you see it until you finish your review.
- A comment on the conversation posts at once. It is never part of the review,
  as on GitHub.
- **Finish review (n)** opens the review dialog. There you choose **Comment**,
  **Approve** or **Request changes**. Request changes needs a summary. So does
  Comment, unless the review holds line comments. Approve needs none.
  Ctrl+Enter (⌘↵ on a Mac) in the summary submits, as in every composer;
  with no review type chosen it moves you to the choice and says why.
- On your own pull request, Approve and Request changes are disabled: "You
  can't approve or request changes on your own pull request."
- If the head moves, check the new diff before choosing a verdict again.
  Without a pending review, uatu won't publish a verdict on a different
  commit from the one you saw. An existing pending review stays attached
  to the commit where you started it.
- **Discard review** removes the pending review and its comments after you
  confirm, and a short message says so.
- Submit and Discard act only on the pending review you were shown. If it
  changed on GitHub since (a comment added in another tab or on
  github.com), uatu refuses and publishes or deletes nothing: "The pending
  review changed on GitHub. Reload to see its current comments." **Reload**
  shows it as it is now. A pending review of more than 100 comments can't
  be checked that way (GitHub lists 100), so uatu refuses to submit or
  discard it and asks you to finish it on GitHub.
- **Resolve conversation** applies on GitHub at once, outside your review.
  On a phone a thread's Resolve sits beside its **Reply…** field and says
  "Applies now".
- If your pending review was started on an older commit than the pull
  request's head, new line comments are refused until you finish or discard
  it: "Your pending review was started on an older commit. Submit or discard
  it first." Replies to existing threads still work.
- Unsent text is kept in the page per pull request and location, and
  restored after a reload. It goes once GitHub has taken it.
- If GitHub saved your change but the page couldn't refresh, use **Refresh**
  to see it. Don't send it again.

**Who posts.** Everything is sent as the GitHub account of the workspace's
credential. Every composer names it, for example "Goes into your pending
review as @octo-reviewer." In a shared Hub, everyone who uses a workspace
posts as that workspace's account, so assign each person their own
credential and workspace when that matters.

## Merging happens on GitHub

uatu shows whether GitHub would merge the pull request now, read-only. The pane
gives the checks and the first blocker. The end of Conversation, where GitHub
has its merge box, lists every blocker, the merge methods the repository
allows, and whether GitHub deletes the head branch. When you have pending
comments, it says "You have n pending comments — finish your review before
merging on GitHub."

The link to the pull request is **Merge on GitHub ↗** when it is ready, and
**View on GitHub ↗** otherwise. uatu has no merge button. GitHub's own page
handles merge queues, rulesets and stacked pull requests, which GitHub's
programmatic merge APIs don't all support.
