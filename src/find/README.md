# src/find/

⌘F — the active surface, the shared find bar and its pluggable engines. See [docs/architecture/find.md](../../docs/architecture/find.md).

## Modules

- `active-surface.ts` — active-surface tracking (which surface the user is working in, tracked from interaction, NOT from DOM focus).
- `find-bar.ts` — the shared find bar, with pluggable engines (preview, chat and terminal).
- `highlight.ts` — highlight painting.
- `matcher.ts` — matching.
- `preview-engine.ts` — the preview's engine.
- `terminal-engine.ts` — the terminal's engine.
- `text-index.ts` — text indexing.
