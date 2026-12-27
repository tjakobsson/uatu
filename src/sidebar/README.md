# src/sidebar/

The left pane. In touch mode the whole pane stack renders fullscreen as the Files tab, an accordion with one pane expanded.

## Modules

- `change-overview.ts` — Change Overview.
- `files-filter.ts` — the Files-pane filter.
- `git-log.ts` — Git Log.
- `ignored-visibility.ts` — ignored-visibility (Files options).
- `pane-stack.ts` — the pure height allocation with per-pane minimums.
- `panes.ts` — pane visibility/sizing.
- `pull-request-pane.ts` — the branch's or the viewed pull request: summary, review, merge readiness.
- `pull-request-scope-model.ts` — the pull request scope's pure rules.
- `pull-request-scope.ts` — the Files pane's tree of a viewed pull request's changed or all files.
- `recent-model.ts` — the incremental disk-write projection behind Recent.
- `recent-view.ts` — Recent's windowed list.
- `search-model.ts` — ⇧⌘F project search: result model.
- `search-open.ts` — ⇧⌘F project search: open-and-jump.
- `search-pane.ts` — ⇧⌘F project search: the pane.
- `shell.ts` — the sidebar shell (panes shell/render).
- `tree-view.ts` — the `@pierre/trees`-backed Files tree.
