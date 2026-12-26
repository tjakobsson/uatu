# Proposal

## Why

The Hub's in-workspace switcher is a dropdown in the sidebar header. On a phone the sidebar shows only on the Files tab, so on Preview, Chat and Terminal nothing says which checkout the page works in, and moving to another checkout means going back to Files first. The dropdown's rows are one line each, a repository's checkouts and its fork control share a header band, Sign out sits among places you switch between, and with a repository or two the menu outgrows the phone it is open on.

The phone layout around it has the same problem at a smaller scale: the pane stack splits a short screen between several panes, Follow takes a full-width row, a Notifications button and a footer take more, and the Files pane spends two header rows before its tree.

## What Changes

- **Touch:** a fifth control in the bottom bar, about 1.5 tabs wide and outside the tablist, names the checkout the page works in, carries the attention badge for other workspaces, and opens the switcher. The sidebar header's dropdown is gone on touch.
- **Desktop:** the sidebar header's chip names the branch and opens the same switcher as a panel under it.
- **The switcher:** one dialog (a full-height sheet on touch, two columns on a phone in landscape, a panel on desktop) with a status card (*Working in*, with Start while the session is stopped), one search field, **Checkouts** (two-line rows ordered by who needs you, grouped under small repository headings when there is more than one repository, each with a More actions menu for Delete worktree, Remove from Uatu and Retry refresh where the checkout allows them, **+ New** for the current repository) and a footer with Hub dashboard and Settings. It is a combobox over a listbox, keyboard-operable and contained.
- **Sign out leaves the switcher;** it stays on the Hub's own pages.
- **Back from the Hub's pages:** a session page remembers where it is (per device and Hub user), and the Hub dashboard, Settings and Add workspace offer `← Back to <workspace> · <what was open>`, pinned to the top of the viewport.
- **Notifications:** enrollment moves to the Hub's Settings page. A workspace page, the Hub dashboard and Add workspace show no Notifications button and only keep an existing enrollment's push worker registered.
- **Phone layout:** the touch pane stack is an accordion (one pane expanded, a pane's title toggles it, remembered per device); Follow moves into a sidebar header menu on touch; the Files pane has one header row and one slim toolbar row, its filter folded behind a search button on touch; Recent rows are one line; the build badge sits under the connection status; a short screen collapses the brand to one row and slims the tab bar; the preview drops its card at phone width; diffs get a compact line-number column on touch and phone widths.
- **Desktop layout:** every expanded pane keeps its chrome plus a few rows when the stack is short; a desktop window narrowed to phone width over a preview offers touch layout for as long as it stays narrow.
- **Accessibility:** the page has one hidden `<h1>`; the tab bar is a `<nav>` landmark holding the tablist; the Files tree's Git colours and row decorations and diffs' changed line numbers reach 4.5:1.

## Capabilities

### New Capabilities
- `workspace-switcher`: the in-workspace switcher: its touch button and desktop chip, the dialog's status card, search, Checkouts rows and footer, and the remembered location the Hub's Back control reads.

### Modified Capabilities
- `touch-navigation`: the tab bar holds the four surface tabs and the switcher button (still never a mode control); the Files tab's stack is an accordion; a narrow window can switch to touch mode and is offered it; a short screen's tab bar is slim.
- `hub-dashboard`: the in-session switcher's navigation, Start, activity and worktree requirements move to the new dialog (status card, Checkouts rows with their More actions, **+ New**), without Sign out; the worktree dialogs' requirement names the switcher's row actions in place of the old picker's; the Hub's pages lead back to where you were.
- `hub-auth`: sign out is offered on the Hub's pages, not in the in-session switcher.
- `sidebar-shell`: expanded panes keep usable content height; the Files pane's chrome is one header row and one toolbar row.
- `follow-mode`: touch mode keeps the Follow chip in a sidebar menu.
- `web-push-notifications`: enrollment lives on the Hub's pages; nothing is preselected there.

## Impact

- Client, plus these server changes in `src/hub/`:
  - The Hub's proxy adds two `<meta>` tags to session pages for the Back control: `uatu-hub-user` names the signed-in user's storage scope, and `uatu-hub-path` names the registered folder that served the page, so a stale tab whose slug is later reused for another folder never writes Back for it.
  - The stopped-session page of a registered workspace writes the Back location too, by the session page's rules.
  - `/api/hub/state` reports a linked worktree's `branch` from its HEAD only: a detached or unreadable HEAD reports none, where it used to fall back to the registration's display name. The field's shape is unchanged. The switcher then says `Detached HEAD` or `Branch unknown`; the dashboard's child rows already fall back to the display name and read as before.
- Code: new `src/shell/switcher.ts`, `src/shell/switcher-model.ts`, `src/shell/switcher-checkouts.ts` (the Checkouts rows, their More actions and **+ New**) and `src/shell/checkout-model.ts` (the rows' pure rules); `src/shell/hub-nav.ts` (the Hub's data and activity), `src/shell/worktree-dialog.ts` (the shared row-action rule and menu), `src/shell/hub-return.ts`, `src/shared/hub-return.ts`, `src/hub/hub-return.ts`, `src/hub/pages.ts`, `src/hub/proxy.ts`, `src/hub/server.ts`, `src/hub/worktree-api.ts` (a refusal names the switcher), `src/shell/follow.ts`, `src/shell/history.ts`, `src/shell/narrow-layout-offer.ts`, `src/chat/ui.ts`, `src/terminal/client.ts`, `src/terminal/panel.ts`, `src/find/shortcut.ts`, `src/preview/anchors.ts`, `src/sidebar/panes.ts`, `src/sidebar/pane-stack.ts`, `src/sidebar/files-filter.ts`, `src/sidebar/recent-view.ts`, `src/sidebar/search-pane.ts`, `src/sidebar/tree-view.ts`, `src/preview/diff-view.ts`, `src/pwa/notification-client.js`, `src/app.ts`, `src/index.html`, `src/styles.css`.
- Tests: unit tests for the pure rules; e2e suites that drove the old menu, the Follow chip, the Files filter and the Notifications button.
- Docs: `ARCHITECTURE.md`, `CLAUDE.md`, `README.md`, `GLOSSARY.md`, `CONTRIBUTING.md` (its testing guidance now verifies user-facing behaviour with e2e tests first and keeps unit tests for pure rules), `docs/SELF-HOSTING.md`, `docs/WORKTREES.md`, `docs/FILES.md`.
- Follow-up: GitHub pull request review (#659) adds a Pull requests section, a Viewing state and its Back to the same switcher; it is not part of this change.
