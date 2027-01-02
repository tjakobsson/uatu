# src/sidebar/

The left pane. In touch mode the whole pane stack renders fullscreen as the Files tab, an accordion with one pane expanded.

## Modules

- `change-overview.ts` — Change Overview.
- `file-match.ts` — paints the part of a name the filter matched.
- `file-row-look.ts` — a file row's icon, Git letter and colours outside the tree.
- `files-filter.ts` — the Files-pane filter.
- `git-log.ts` — Git Log.
- `ignored-visibility.ts` — ignored-visibility (Files options).
- `pane-stack.ts` — the pure height allocation with per-pane minimums.
- `panes.ts` — pane visibility/sizing.
- `recent-model.ts` — the incremental disk-write projection behind Recent.
- `recent-view.ts` — Recent's windowed list.
- `search-model.ts` — ⇧⌘F project search: result model.
- `search-open.ts` — ⇧⌘F project search: open-and-jump.
- `search-pane.ts` — ⇧⌘F project search: the pane.
- `shell.ts` — the sidebar shell (panes shell/render).
- `shortcuts.ts` — the keyboard shortcuts panel.
- `tree-view.ts` — the `@pierre/trees`-backed Files tree.
