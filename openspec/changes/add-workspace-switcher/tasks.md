# Tasks

## 1. The switcher

- [x] 1.1 Add `src/shell/switcher-model.ts`: the button's spoken name, middle truncation, search matching and arrow-key movement. Verify `src/shell/switcher-model.test.ts`.
- [x] 1.2 Add `src/shell/switcher.ts` and the markup: the touch button in `#touch-tab-bar` outside the tablist, the desktop chip, the body-level `#hub-menu` dialog (status card, search combobox, Checkouts listbox, footer), its backdrop, focus containment, Escape and focus return. Verify `src/shell/switcher.test.ts`.
- [x] 1.3 Rework `initHubNav` to register its adapter: the status card's facts and Start, two-line Checkouts rows (status order, spinner, states, `role="option"`) grouped by repository when there is more than one, **+ New** for the current repository, no Sign out; keep stable row nodes. Verify `src/shell/hub-nav.test.ts`.
- [x] 1.4 Styles for the sheet, the panel, two-line rows (15px/13px type, rows at least 54px, targets 44px), sticky repository headings, both themes and the landscape two-column sheet.

## 2. Back from the Hub's pages

- [x] 2.1 Remember a Hub session page's location per device and Hub user (`src/shell/hub-return.ts`, started by hub-nav once the Hub answers; key and record in `src/shared/hub-return.ts`; the user scope from the proxy's `uatu-hub-user` meta). Verify `src/shell/hub-return.test.ts`.
- [x] 2.2 Offer `← Back to <label>` on the dashboard, Settings and Add workspace (`src/hub/hub-return.ts`, mounted by `authenticatedChrome`), pinned to the top of the viewport, only for a registered, present workspace, `Stopped` when stopped. Verify `src/hub/hub-return.test.ts` and `src/hub/pages.test.ts`.

## 3. Phone and layout

- [x] 3.1 Touch accordion: one expanded pane per device, title buttons with `aria-expanded`, slim 44px headers, revealed panes expand. Verify `tests/e2e/mobile.e2e.ts`.
- [x] 3.2 Follow in the touch sidebar menu with its dot. Verify `tests/e2e/mobile.e2e.ts` and the suites that switch Follow (`clickFollowChip`).
- [x] 3.3 Notifications: no workspace trigger, `reconcileNotifications`, nothing preselected in Settings. Verify `tests/e2e/notifications.e2e.ts` and `notification-layout.e2e.ts`.
- [x] 3.4 Compact Files pane: one header row, one toolbar row, the filter behind a search button on touch, one-line Recent rows, the build badge under the connection status. Verify `tests/e2e/recent-files.e2e.ts`, `files-pane-filter.e2e.ts`, `sidebar.e2e.ts` and the media suites (`fillFilesQuery`).
- [x] 3.5 Pane minimums in the desktop stack (`allocatePaneHeights`). Verify `src/sidebar/pane-stack.test.ts`.
- [x] 3.6 Compact diff line numbers, the phone preview without a card, contrast for the Files tree and changed line numbers, the hidden `<h1>` and the tab bar's `<nav>`, the short-screen brand and tab bar, and the narrow-window layout offer. Verify `src/shell/narrow-layout-offer.test.ts`, `src/chat/shell.test.ts` and `tests/e2e/mobile.e2e.ts`.

## 4. Tests and docs

- [x] 4.1 Update e2e suites that drove the old menu (`hub-switcher`, `hub-stopped-session`, `worktree-*`, `terminal-hub-navigation`, `hub-chat-preferences`) and add `tests/e2e/workspace-switcher.e2e.ts` and `tests/e2e/hub-return.e2e.ts` through a real Hub. Verify the listed suites pass.
- [x] 4.2 Update `ARCHITECTURE.md`, `CLAUDE.md`, `README.md`, `docs/WORKTREES.md` and `docs/FILES.md`. Verify by reading them against the code.
