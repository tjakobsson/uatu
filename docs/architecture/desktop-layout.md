# Desktop layout by width

Three modules decide what a desktop window has room for, and none of them
overwrites a stored choice to do it:

- `shell/sidebar-visibility.ts` owns whether the sidebar shows. Above 900 px it
  is a column with a stored collapse choice, and it can *yield* that column to
  Chat. At 900 px and below (`DRAWER_QUERY`, mirrored in `styles.css`) it is the
  rail plus a drawer over the inert work area, closed by its button, Escape, a
  press on the scrim, and `revealPreviewSurface()` when a document is opened.
  `index.html` applies the stored width, collapse and panes before first paint
  (restated, and held to the TypeScript by `shell/boot-stamp.test.ts`) and keeps
  the places of the workspace switcher and the terminal's buttons
  (`data-hub-pending`, `data-terminal-pending`) until the server has answered.
- `chat/surface.ts` owns Chat's side of the work row. `resolveChatLayout` is the
  whole rule: under `CHAT_ROW_COMFORTABLE_WIDTH` the sidebar yields; where the
  two minimum widths fit, Chat is the split; where they do not, a stored open
  panel collapses and one the user just asked for covers Preview
  (`data-chat-overlay`) until something is opened in Preview
  (`uncoverPreview()`).
- `shared/separator.ts` makes the dividers of the sidebar, its panes, Chat, the
  terminal and its panes, and Both's two panes keyboard-operable `separator`s;
  each owner keeps its own drag, limits and storage. The outline's edge is
  resized with a pointer only.

`shell/skip-links.ts` brings each surface on screen the way its own control does
and focuses it. Focus has one ring: the global `:focus-visible` rule in
`styles.css` (`--focus-ring`); a control whose surroundings clip it sets only
`outline-offset: -2px`.
