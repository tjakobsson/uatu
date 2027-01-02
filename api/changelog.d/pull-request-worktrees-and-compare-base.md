## Hub 17 / Workspace 41 (pull request worktrees and compare base)

Compatibility: breaking (Hub schema); additive (accepted requests, workspace)

### Changes

- `POST /api/hub/worktrees/create` accepts `mode: "pull-request"` with `pullRequest: { number, remote }` and no `base` or `baseRef`. The Hub makes no GitHub call. It fetches `refs/pull/<number>/head` from that configured remote with the parent workspace's credential policy, as `fetch` does, and never prompts. It then checks the commit out on local branch `pr/<number>`, whose upstream is that ref on that remote. The recorded creation origin (`sourceRef`) and the checkout's `upstream` are `refs/pull/<number>/head`.
- An existing `pr/<number>` whose upstream is exactly that ref on that remote is checked out as it is, never reset or fast-forwarded. Any other existing `pr/<number>` is refused as `branch-exists`. A pull request the remote does not publish is refused as `ref-unavailable`, with a message saying the remote may not be the pull request's GitHub repository. A remote the repository does not have, a number that is not a positive integer and a malformed remote name are refused as `invalid-input`. None of these refusals creates a branch or a checkout.
- A successful pull-request creation reports `pullRequestHead`, the fetched head as 12 hex digits, and its checkout carries `head`. They differ when an existing branch was reused.
- `CreateWorktreeRequest.mode` gains `pull-request`, the request gains `pullRequest`, and `WorktreeOperationResult` gains `pullRequestHead`. Both schemas are closed, so the revision increments even though every existing request remains valid.
- `RepositorySnapshot.base.mode` can be `pull-request`: the checked-out branch's open pull request supplies the `base` compare target, measured from GitHub's base commit when it is local, else from the local remote-tracking base branch.
- `RepositorySnapshot.base` gains `pullRequest: { number, ref, state }`, where `ref` names `<remote>/<baseRefName>` and `state` is `exact`, `stale` or `missing`. `mode` is `pull-request` for `exact` and `stale`; `missing` keeps the default resolution's mode. A merged or closed pull request supplies no base.
- `RepositorySnapshot.base` is an open object, so the workspace revision stays 41.

### Migration

Hub clients that generate request and result types from OpenAPI must regenerate against Hub revision 17. Strict validators for revision 16 reject the new mode, the `pullRequest` request field and the `pullRequestHead` result field. Existing `new-branch`, `existing-local` and `remote-tracking` requests are unchanged. To check out a pull request from a fork, send `{ mode: "pull-request", pullRequest: { number, remote } }` and expect branch `pr/<number>`. A same-repository pull request can still use `fetch` and then `remote-tracking` on its head branch, which keeps it pushable. Older Hubs refuse the new mode as `invalid-input`.

Workspace clients need no migration. Those that branch on `base.mode` should treat an unknown mode like the default resolution and may label `pull-request` from `base.pullRequest`.
