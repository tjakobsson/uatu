# src/document/

Document + repository git concerns: data, not rendering.

## Modules

- `classify.ts` — text/binary classifier.
- `diff.ts` — diff fetcher.
- `git-base-ref.ts` — compare-base resolver.
- `git-data.ts` — the repository-level git sweep: changed files, commit log, repo metadata.
- `git-objects.ts` — a commit's blobs and tree straight from Git, LFS pointers.
- `languages.ts` — language detection.
- `metadata.ts` — metadata parsing.
- `pull-request-base.ts` — the branch's pull request base that `base` resolves from, set by the GitHub service; no `src/github/` import.
- `pull-request-refs.ts` — the explicit, narrow pull request fetch into `refs/uatu/pull/<n>/head`, pruned to 20.
