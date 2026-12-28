# Discovery, updates, and recovery

The CLI starts HTTP and prints its existing readiness URL while discovery runs.
State distinguishes `indexing`, `ready`, `recovering`, and `error`; an incomplete
inventory does not prove that a requested document is absent. Direct navigation
can resolve one allowed path without waiting for the rest of the tree.
An unresolved direct link retains its relative destination while indexing is
incomplete or failed; successful recovery opens that destination rather than
an unrelated default. Explicit navigation or enabling Follow cancels the wait.

`server/file-observer.ts` starts observation before its discovery walk. Native
subscriptions cover directory roots and can be shared with nested roots.
Recovery opens fresh coverage before releasing the old observer. A single-file root observes its parent but accepts only
that file. The observer bounds metadata work to 16 concurrent paths, excludes
denied directories before descent, and does not follow symlink entries.
Unsupported recursive watching and explicit polling use Chokidar's normalized
initial events instead. Both backends supply stats to the index and normalize
atomic replacement with a short removal delay. Polling takes each file's and
directory's baseline stat asynchronously, after the watch is registered, so
an edit or a new child that lands first would never be reported. The polling
observer therefore checks every reported file state and every reported
directory once more, a second later: a missed edit is reported then, and a
missed child is handed to Chokidar (`add`), which watches and reports it. A
path found removed is reported removed. A path found to be a symlink, or of the
other type, is reported removed and handed back (`unwatch`, then `add`) to
re-register that path under the watch policy. The watched path itself keeps
its registration because it has no parent subscription to discover a later
replacement. Unwatching a directory does not guarantee that Chokidar closes
every existing descendant poller; the check drops its own descendant state,
not Chokidar's entire subtree. Missed-child handoff validates ancestors below
the configured root, then rechecks the directory's type and identity after
the awaited validation. Stale directory generations and closed observers
discard pending handoffs. The configured root and its ancestors remain trusted;
these metadata checks are not atomic containment for concurrent filesystem
replacement or later content reads. Checks use one-shot timers per reported
state, with at most 16 paths checked concurrently across batches, not
periodic whole-tree rescans. A path
replaced during validation is scheduled for another check.

The index reuses discovery stats but checks live writes again because
Chokidar's poller (`fs.watchFile`) follows links. `document/contained-file.ts`
checks those writes, render, file facts, the diff's worktree side, project
search, unknown-type sniffing, and untracked line counts. A configured
directory root may itself be a symlink. Below it, no path segment may be a
link, and the target must be a regular file. Reads check each component
before opening the normalized path without following a final link. If an
atomic save changed the file's identity, a second walk must match the open
handle before any read. A refusal behaves like a missing file: the index
drops the path, `/api/document` answers a final 404, and search skips the
file. Static fallback serving checks real-path containment separately, which
also allows an in-root directory link.

A native rename notification may name only the temporary source. The observer
coalesces those notifications into a shallow metadata check of the containing
directory, including existing entries that may have been replaced. A single-file
root rechecks only its allowed target. Unchanged subdirectories are not crawled;
ordinary content-change notifications still inspect only the reported path.

`server/file-index.ts` owns each root's path map, directory membership, and
classification queue. Known extensions need no content read; unknown types
use the existing 8 KB sniff with at most eight concurrent classifications.
`newest-document.ts` maintains Follow's catch-up candidate without sorting the
whole corpus per edit. File batches use a 150 ms trailing debounce with a
two-second maximum wait, preserve every affected path, and yield between
256-entry publication chunks. Initial discovery never acts as a Follow edit.

`server/repository-refresh.ts` owns Git refreshes separately. It shares common
work across comparison targets and marks results pending, stale, ready, or
failed. Collection is triggered by file batches and, while document
subscribers exist, by `server/git-observer.ts`. That observer works like VS
Code's Git extension: non-recursive watches on the Git directory, the shared
Git directory of a linked worktree, and the directories holding the current
branch and compare-base refs. It ignores lock and temp files, `objects`,
`FETCH_HEAD` and fsmonitor cookies, and re-resolves its paths when a `HEAD`
moves. A watch root narrower than its repository also gets one recursive
working-tree watch on the repository top level, because edits outside the root
never reach the content watcher. Inside a root, the content watcher forwards
every path it sees (its `raw` event), including the ones its policy excludes,
such as `dist/`, `node_modules`, `.uatu.json` excludes and gitignored paths.
The observer drops `.git` paths and untracked paths the top-level `.gitignore`
matches, and keeps tracked files it matches (`git ls-files --cached --ignored`,
refreshed on index and any `.gitignore` change). The browser never polls for
repository data. In polling mode, or after a watch fails, a collection runs
every 5 s instead, as v0.7.0 always did. Collections start at most
once per 2 s after the first prompt one; Git reads run with
`GIT_OPTIONAL_LOCKS=0`, so collection never rewrites the index it observes. A
result identical to the published one (ignoring Git's wall-clock
`relativeTime`) publishes nothing and keeps its generation, and "stale" is
announced only when a collection is still pending after one second. Those
operations never initiate a document scan. Source and Rendered responses read
fresh bytes and filesystem facts without waiting for Git. The browser enriches
the facts strip through `/api/document/facts`, with one current in-flight
request and revision/generation checks on completion. Commit ages in the Git
Log and the commit preview are rendered in the browser from `committedAtMs`
(`shell/commit-ages.ts`, one ticker, paused while the page is hidden). Diff
mode re-fetches the active diff after a repository update only when that
file's diff inputs moved (`preview/diff-input-key.ts`: `HEAD`, compare base and
target, and the file's change entry). Session shutdown cancels repository Git
subprocesses and prevents subsequent collection steps from starting under the
cancelled operation.

Ignore-policy changes, observation failures, and authenticated explicit
`POST /api/index/recover` requests rebuild affected roots. Replacements collect
a coherent inventory before taking ownership, and current exposure rules apply
to reads while recovery is pending. Policy-file revisions are checked across
matcher loading and watcher readiness: an edit already present in the watcher's
initial baseline still triggers reconciliation rather than waiting for another
edit. Automatic observation recovery has bounded
retries; the UI offers Retry indexing after failure. Browser transport recovery
alone consumes current server state rather than starting another filesystem
walk. There is no periodic document-tree rescan.

`shared/document-updates.ts` supplies the Hub/browser reducer. Per-file revisions
invalidate Source, Rendered, split, Diff, and image representations even when
mtime is unchanged. Snapshots retain the latest eligible edit so a returning
Follow client can catch up once; repository updates cannot replay that edit.
Content-only patches avoid tree path reconciliation. Membership changes use
the tree library's incremental methods, whose internal visible-row projection
may still be rebuilt. Full snapshots and explicit filter changes can reset the
tree. Index watch/stat/directory counters and the Git observer's
`git_observer.events_total` and `git_observer.fallback_total` remain available
to the existing watchdog diagnostics.
