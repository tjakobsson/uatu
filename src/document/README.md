# src/document/

Document + repository git concerns: data, not rendering.

## Modules

- `classify.ts` — text/binary classifier.
- `diff.ts` — diff fetcher.
- `git-base-ref.ts` — compare-base resolver.
- `git-data.ts` — the repository-level Git sweep and on-demand commit files. Commit links use the real Git-relative prefix of each watched directory, not the name of a symlink.
- `languages.ts` — language detection.
- `metadata.ts` — metadata parsing.
