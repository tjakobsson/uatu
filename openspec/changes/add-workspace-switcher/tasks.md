# Tasks

## 1. The switcher

- [x] 1.1 Add `src/shell/switcher-model.ts`: the button's spoken name, middle truncation, search matching and arrow-key movement. Verify `src/shell/switcher-model.test.ts`.
- [x] 1.2 Add `src/shell/switcher.ts` and the markup: the touch button in `#touch-tab-bar` outside the tablist, the desktop chip, the body-level `#hub-menu` dialog (status card, search combobox, Checkouts listbox, footer), its backdrop, focus containment, Escape and focus return. Verify `src/shell/switcher.test.ts`.
- [x] 1.3 Rework `initHubNav` to register its adapter: the status card's facts and Start, two-line Checkouts rows (status order, spinner, states, `role="option"`) grouped by repository when there is more than one, **+ New** for the current repository, no Sign out; keep stable row nodes; a stopped row starts on a plain activation only, an unavailable row is no link, Start keeps keyboard focus, and repositories sharing a name show their paths. Verify `src/shell/hub-nav.test.ts` and `tests/e2e/workspace-switcher.e2e.ts` ("a modified or middle click on a stopped checkout opens it elsewhere and starts nothing here", "a missing folder's row is no link, so nothing can open it", "Start in the status card keeps keyboard focus through Starting… and Start failed, then hands it to the search", "repositories that share a name are told apart by their paths").
- [x] 1.4 Styles for the sheet, the panel, two-line rows (15px/13px type, rows at least 54px, targets 44px), sticky repository headings, both themes and the landscape two-column sheet.

## 2. Back from the Hub's pages

- [x] 2.1 Remember a Hub session page's location per device and Hub user (`src/shell/hub-return.ts`, started by hub-nav once the Hub answers; key and record in `src/shared/hub-return.ts`; the user scope from the proxy's `uatu-hub-user` meta). Verify `src/shell/hub-return.test.ts`.
- [x] 2.2 Offer `← Back to <label>` on the dashboard, Settings and Add workspace (`src/hub/hub-return.ts`, mounted by `authenticatedChrome`), pinned to the top of the viewport, only for a registered, present workspace, `Stopped` when stopped, following the dashboard's own state reads. Verify `src/hub/hub-return.test.ts`, `src/hub/pages.test.ts` and `tests/e2e/hub-return.e2e.ts` (including "Add workspace offers the same Back, and it reopens the document", "stopping the remembered workspace on the open dashboard marks Back stopped without a reload", "removing the remembered workspace on the open dashboard hides Back without a reload" and "another Hub user signed in on the same browser has a Back of their own").

## 3. Phone and layout

- [x] 3.1 Touch accordion: one expanded pane per device, title buttons with `aria-expanded`, slim 44px headers, revealed panes expand. Verify `tests/e2e/mobile.e2e.ts` "the pane stack is an accordion: a title tap expands one pane into the whole stack".
- [x] 3.2 Follow in the touch sidebar menu with its dot. Verify `tests/e2e/mobile.e2e.ts` "Follow lives in the sidebar menu, with a dot while it is on" and the suites that switch Follow through `clickFollowChip`.
- [x] 3.3 Notifications: the trigger on the Hub's Settings only (no workspace, dashboard or Add workspace trigger), `reconcileNotifications` everywhere else, nothing preselected in Settings. Verify `src/hub/pages.test.ts`, `tests/e2e/notification-layout.e2e.ts` "a workspace and the Hub's dashboard offer no notification control in any layout; only the Hub's Settings does" and `tests/e2e/notifications.e2e.ts`.
- [x] 3.4 Compact Files pane: one header row, one toolbar row, the filter behind a search button on touch, one-line Recent rows, the build badge under the connection status. Verify `tests/e2e/recent-files.e2e.ts` "Files controls fit 320px and phone widths" and "Recent rows are one line, 32px tall on desktop and 44px in touch mode" (both engines), `tests/e2e/files-pane-filter.e2e.ts` "touch Files filter › the search button opens the filter; leaving it empty or Escape folds it again", `tests/e2e/sidebar.e2e.ts` "the build badge sits under the connection status in the sidebar header", and the media suites that filter through `fillFilesQuery`.
- [x] 3.5 Pane minimums in the desktop stack (`allocatePaneHeights`), fitted in the DOM only so stored heights survive a shrunk window. Verify `src/sidebar/pane-stack.test.ts` and `tests/e2e/sidebar.e2e.ts` "shrinking the window fits the panes without forgetting their heights; restoring it brings them back".
- [x] 3.6 Compact diff line numbers, the phone preview without a card, contrast for the Files tree and changed line numbers, the hidden `<h1>` and the tab bar's `<nav>`, the short-screen brand and tab bar, and the narrow-window layout offer. Verify:
  - compact diff line numbers: `tests/e2e/diff-view.e2e.ts` "Diff line numbers keep Pierre's column on a wide desktop and turn compact at phone width" and `tests/e2e/ipad.e2e.ts` "iPad touch mode › a diff in touch mode has the compact line-number column at tablet width, and desktop mode restores Pierre's";
  - the phone preview: `tests/e2e/mobile.e2e.ts` "touch preview chrome › at phone width the preview drops its card and pins an opaque header";
  - the `<h1>` and `<nav>`: `tests/e2e/mobile.e2e.ts` "one visually hidden h1 names the app on every tab, and the tab bar is a navigation landmark" and `src/chat/shell.test.ts` "exposes exactly four ordered touch tabs with selection semantics";
  - the short screen: `tests/e2e/mobile.e2e.ts` "touch phone in landscape › the tab bar is a 40px row of icons whose tabs reach 4px above it" and "touch phone in landscape › the Files tab's brand is one slim row without the build badge";
  - the layout offer: `src/shell/narrow-layout-offer.test.ts` and `tests/e2e/ipad.e2e.ts` "narrow fine-pointer window › narrowing over a preview keeps the preview in view and offers touch layout; Switch takes it" and "narrow fine-pointer window › Not now holds for the page, and a stored desktop choice is never offered touch layout";
  - the Files tree and changed line-number contrast has no automated check.

## 4. Tests and docs

- [x] 4.1 Update e2e suites that drove the old menu (`hub-switcher`, `hub-stopped-session`, `worktree-*`, `terminal-hub-navigation`, `hub-chat-preferences`) and add `tests/e2e/workspace-switcher.e2e.ts` and `tests/e2e/hub-return.e2e.ts` through a real Hub. Verify the listed suites pass.
- [x] 4.2 Update `ARCHITECTURE.md`, `CLAUDE.md`, `README.md`, `docs/WORKTREES.md` and `docs/FILES.md`. Verify by reading them against the code.
