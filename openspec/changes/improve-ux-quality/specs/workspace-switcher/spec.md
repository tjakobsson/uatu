## MODIFIED Requirements

### Requirement: The switcher names where you work
The switcher SHALL name the workspace the page works in, then its branch: for a Git checkout the repository's name with the branch as secondary text (`Detached HEAD` or `Branch unknown` when that is the fact, never a guess), and otherwise the display name alone. Each label is cut on its own when too long. The switcher SHALL be offered whenever the page is served by a Hub, and be absent otherwise.

#### Scenario: Touch mode's switcher button
- **WHEN** a Hub-served workspace on `feat/switcher` in repository `uatu` is shown on a 390×844 touch phone
- **THEN** the bottom bar's last control, about one and a half tab cells wide with a divider before it, shows a branch glyph over `uatu` with `feat/switcher` in smaller muted text below, each cut in the middle when long
- **AND** it is a button outside the tablist: it never reads as selected, the arrow keys that rove the four tabs skip it, and it is one Tab stop after the tabs
- **AND** its accessible name reads like `Switch. Working in uatu, feat/switcher. 1 other workspace needs your answer: notes.`, naming the workspaces it counts (the first three of more)
- **AND** it carries the attention badge under the existing badge rules, for the most urgent of what the others need (an answer, a look at finished work, or nothing yet while agents work): their number alone, at the glyph's shoulder and off the name, with the button's name and tooltip saying it in full, and a shape for each: a filled amber disc for waiting, a closed ring for finished, and a small spinner at rest beside a bare number for working; its face dims while the session is stopped, and it is present on every tab

#### Scenario: A phone in landscape
- **WHEN** the same page is shown on an 844×390 touch phone
- **THEN** the button puts the glyph, the badge's number, the workspace name and the branch on one line in the slim bar, and a tap at its centre reaches it

#### Scenario: Desktop's chip
- **WHEN** the same workspace is shown in desktop mode
- **THEN** the sidebar header's chip shows the branch glyph with the session's liveness dot, `uatu` and then `feat/switcher` in muted text, with the same accessible name as the touch button
- **AND** the name has the chip's first line to itself; the second holds the branch and, at its far end, the attention badge, which says whose it is (`2 other waiting`, `1 other done`, `1 other working`) and never counts this workspace
- **AND** activating it opens the switcher
- **AND** the dot shows running only while the page is connected; while it connects or reconnects the dot is neutral, whatever the Hub last reported

#### Scenario: A long workspace name
- **WHEN** the workspace name is longer than the chip
- **THEN** the name is cut with an ellipsis only where the chip ends, never for the branch or a badge, the branch, cut in its middle when long, stays visible below it (large text gives the branch's place to an attention badge), and the chip's tooltip carries both in full

#### Scenario: A linked worktree
- **WHEN** the page works in a linked worktree on `feature/alpha` of repository `atlas`
- **THEN** every face names `atlas` first and `feature/alpha` second

#### Scenario: The collapsed sidebar's rail
- **WHEN** the same workspace is shown in desktop mode with the sidebar collapsed to its rail
- **THEN** the rail carries a branch-glyph button with the chip's accessible name (also its tooltip) and the attention badge's number at the glyph's shoulder, inside the button, which opens the same switcher beside the rail and takes focus back when it closes
- **AND** the number has the touch button's shapes, so waiting and working differ without colour
- **AND** its label is the workspace's name, where the rail shows labels: on one line, or on two that meet at one of the name's own separators (`payments-` over `api`), a line too long for the rail cut at its end and never broken inside a word

#### Scenario: A first Hub read that fails
- **WHEN** a Hub-served page's first read of the Hub's state gets no answer, or a busy or failing Hub's
- **THEN** the page asks again on a backoff, without a reload
- **AND** once the Hub answers, the switcher is offered and the page's location is remembered for the Hub pages' Back, as on a first read that answers

#### Scenario: Outside a Hub
- **WHEN** a session is not served by a Hub
- **THEN** there is no switcher button and the bar has its four tabs, and the sidebar header has no chip

#### Scenario: Standalone checkout with a `.git` file and unreadable HEAD
- **WHEN** a standalone workspace uses a `.git` file (such as `--separate-git-dir`), has no registered worktree children, and its HEAD cannot be read
- **THEN** without extending `/api/hub/state`, the Hub publishes neither branch nor `createWorktree`, so the switcher falls back to the workspace's display name (matching the Hub dashboard)

### Requirement: Checkout rows show what helps you choose
**Other workspaces** SHALL list every Hub workspace except the current one, which the status card names, ordered by who needs you. Each row SHALL have at most two lines, and tapping it SHALL go to its checkout. The heading SHALL carry **+ New worktree** when the current repository can host worktrees. Checkouts of several repositories SHALL be grouped by repository, with a compact heading where the rows do not name it.

#### Scenario: Two lines and an order
- **WHEN** the switcher lists other checkouts
- **THEN** line 1 is the checkout's name: the repository for a main checkout, the branch for a worktree, the display name otherwise
- **AND** line 2, muted, is the branch unless line 1 already is the branch; then, when another workspace has the same name (for a worktree, another of its repository's), the shortest tail of the workspace's path that the others do not share (`…/work/api`; the whole path in the row's accessible name), or its stable id when no path is known; then one state
- **AND** on a 390px phone a long branch or path is cut on its own and the state word stays whole, so `Needs your answer` never reads as idle
- **AND** rows are ordered awaiting you, working, finished, idle, stopped, then unavailable; without headings, that order runs across the repository's checkouts and plain folders alike

#### Scenario: Checkouts of two repositories
- **WHEN** the switcher opens in `atlas · main` and the Hub also has `atlas`'s worktrees `feature/alpha` and `fix/pane-heights` and the repository `beacon` with its worktree `feat/search`
- **THEN** Other workspaces shows a group headed `atlas` holding `feature/alpha` and `fix/pane-heights`, then a group headed `beacon` holding `beacon` and `feat/search`, each group a labelled group named by its repository
- **AND** each heading is the repository's name, small and muted, and sticks to the top of the scrolling list while its group's rows pass under it
- **AND** groups with a row that awaits the user come first, then those with a running one, then the stopped, then the unavailable; among equals the current repository's group comes first, the others follow by name, and folders outside any repository come last under `Other folders`; within a group the rows keep their two lines and their order by who needs you, and no row repeats its repository on line 2
- **AND** the current checkout's repository counts even without another row of its own, so a list of only `beacon`'s checkouts still has its heading
- **AND** folders outside any repository never count as a repository, so one repository and a plain folder have no headings
- **AND** when a Hub list refresh (such as another repository being registered or forgotten, or a same-name repository adding path detail) turns the list from flat to grouped or back while the switcher is open, every row and its clickable link stay the same element and live layout shifts wait for an in-flight pointer press to release, so a press on a row is not lost; on release the whole dialog catches up, so a section the refresh emptied folds and the search's `aria-expanded` follows
- **AND** typing `beacon` in the search lists that repository's checkouts under their heading

#### Scenario: Repositories with one checkout each
- **WHEN** a group holds only its repository's main checkout, whose row already reads the repository's name
- **THEN** the group has no visible heading, and keeps the repository as its accessible name
- **AND** a list made only of such groups reads as one plain list

#### Scenario: Repositories that share a name
- **WHEN** two repositories in the list share the name `atlas`, at `/home/me/work/atlas` and `/home/me/play/atlas`
- **THEN** each heading adds the shortest tail of its path that the other does not share (`atlas · …/work/atlas`, `atlas · …/play/atlas`), so the two differ even on a 390px phone
- **AND** when the shared name is too long for the heading, the name is cut and the tail stays whole
- **AND** each group's accessible name and the heading's tooltip carry the whole path

#### Scenario: States on line 2
- **WHEN** other checkouts await the user, work, finished, are stopped, are missing, or conflict
- **THEN** line 2's state reads `Needs your answer` (amber), `Working` (with a spinner in place of the status dot), `Finished`, `Stopped` (with a hollow dot), `Missing checkout` / `Missing folder`, or `Identity conflict`, and an idle running checkout carries no state word
- **AND** a missing or conflicting checkout cannot be opened; its More actions offer Retry refresh and Remove from UatuCode

#### Scenario: Going to another checkout
- **WHEN** the user taps a running checkout's row
- **THEN** the page navigates to that checkout's stable session URL; a stopped one is started first (`Starting…` on its row), and a locked credential routes to the Hub's start flow
- **AND** a row that reads `Needs your answer` opens the workspace with Chat in front, on the conversation that waits
- **AND** a modified click or middle click keeps the link's open-elsewhere behaviour
- **AND** leaving the page closes the switcher, so the browser's Back to a page kept in its back/forward cache does not show the sheet still open over it

#### Scenario: Whose worktree it creates
- **WHEN** the heading carries **+ New worktree**
- **THEN** its text reads `+ New worktree in <repository>`, naming the current repository, and `+ New worktree` where the row has no room for all of that beside the heading on one line; the tooltip and accessible name always name the repository

#### Scenario: Creating a worktree
- **WHEN** the user activates **+ New worktree** in the list's heading
- **THEN** the worktree menu opens (From a new branch, From an existing branch, Add existing worktree) for the current repository
- **AND** after creation the user stays where they are, and the existing confirmation offers Start and open

#### Scenario: Privacy of other workspaces
- **WHEN** other workspaces report activity
- **THEN** their rows show states only, never conversation content or titles

### Requirement: The switcher is one dialog with a status card, search, Checkouts and a footer
Activating the switcher SHALL open one labelled modal dialog titled `Switch`: a sheet from the bottom edge on touch and a panel under the chip on desktop, with the same sections, words and order. From top to bottom it SHALL hold a status card, one search field that reads `Find a workspace`, **Other workspaces** and a footer with `Hub dashboard` and `Settings`; the list SHALL fold away, heading and all, while it has no row to show and no **+ New worktree** to carry. It MUST NOT offer Sign out.

#### Scenario: The status card
- **WHEN** the switcher opens on `uatu · feat/switcher`
- **THEN** the card reads `Working in uatu · feat/switcher`
- **AND** while the current session is stopped the card reads `Working in … · Stopped` with Start, which starts the session in place without navigating, reads `Starting…` until the session reports running (or the live-channel confirmation wait times out so recovery stays possible), and starts nothing more when pressed again meanwhile
- **AND** when the current checkout is missing or replaced, the card names that in place of `Stopped` (`Missing checkout`, `Missing folder` or `Identity conflict`) and offers no Start
- **AND** where the two do not fit, the branch gives way before the repository's name and is cut in its middle, keeping its start and its last characters; the state stays whole and the tooltip has both names in full

#### Scenario: One search
- **WHEN** the user types `feat` in the search field
- **THEN** the status card folds away and the list shows only rows whose name, display name, stable id, branch, line-2 path (whole, not its shown tail), state or repository match, under their repository headings
- **AND** when nothing matches the section folds away, and clearing the field brings the status card and every row back
- **AND** on touch the field is not focused on open, so the keyboard does not cover the list; on desktop focus starts in it
- **AND** on touch the open sheet fits the visible viewport, so once the field is focused the software keyboard covers none of its rows

#### Scenario: Keyboard and screen readers
- **WHEN** focus is in the search field
- **THEN** it is a combobox over the workspaces listbox: ArrowDown and ArrowUp move the active row and wrap at both ends, Enter activates it, and Escape closes the dialog (or an open row/worktree menu inside it) without acting on surfaces behind it such as the document Outline or the touch Terminal tab, with focus returned to the control that opened it
- **AND** Tab and Shift+Tab stay inside the dialog while it is open
- **AND** while it is open, the find shortcuts (⌘F, ⇧⌘F, ⌘G and their Ctrl forms, and UatuCode Desktop's, which reach the page through its host bridge) and the terminal's (Ctrl/⌘+` and its Shift form, which toggle the terminal, switch to the touch Terminal tab or split) do not act on the surfaces behind it
- **AND** opening it closes a popover left open behind it (Files options), so nothing sits above the dialog
- **AND** each repository group is a labelled group, each row is named by both its lines and its state in words plus what Enter does, and no state relies on colour alone
- **AND** the workspaces listbox owns only its rows (options) and repository groups; each row's More actions button is a control outside it, shown at the row's right end and reached by Tab in row order
- **AND** every control in the dialog has a tap box at least 44px tall on touch

#### Scenario: A sheet as tall as its content
- **WHEN** the switcher opens on a touch screen with room to spare
- **THEN** the sheet stands on the screen's bottom edge, as tall as its sections, and scrolls its list only when it reaches the top inset
- **AND** a search that shortens the list leaves the sheet's height as it was until the field is cleared

#### Scenario: A sheet beside a rail
- **WHEN** the switcher opens where the tab bar is a rail inside a wide side inset, on a screen more than 500 CSS px tall
- **THEN** the sheet has the bounds of the Chat picker's sheet: it keeps clear of the rail's side and of the home indicator
- **AND** where the screen's lower corners would not cut it, as on a folded iPhone Duo held upright, it stands on the bottom edge with only its top corners rounded, like the sheet above a bottom bar
- **AND** where they would, as in landscape, it floats with every corner rounded

#### Scenario: Whose checkouts these are
- **WHEN** a repository's group carries a visible heading
- **THEN** the heading and its rows are enclosed together, set apart from the next group and from rows outside any repository

#### Scenario: A narrow desktop window
- **WHEN** the switcher opens in desktop mode in a window 390px wide, from the chip or from the collapsed sidebar's rail
- **THEN** the panel stays whole inside the viewport, its left edge moved in from its anchor as far as it needs

#### Scenario: Landscape phone
- **WHEN** the switcher opens on an 844×390 touch phone
- **THEN** it fills the screen in two columns: the status card, search and footer on the left and the list on the right, rows keeping their two lines; the list scrolls and the sheet itself does not
- **AND** with the software keyboard up the sheet fits the short visible viewport: the status card and footer fold away, and the list ends above the keyboard with its last row reachable

#### Scenario: A Hub with nothing else to list
- **WHEN** the switcher opens on a Hub whose only workspace is the current one, a plain folder outside any repository
- **THEN** it holds the status card, the search field and the footer, with no **Other workspaces** heading over an empty list

#### Scenario: Sign out stays on the Hub's pages
- **WHEN** the user wants to sign out from a workspace
- **THEN** the switcher's footer offers Hub dashboard and Settings, and Sign out is on those pages

### Requirement: Each checkout row offers its actions
Beside each workspace row, a More actions button SHALL offer what the Hub's state allows for that checkout: Delete worktree, Remove from UatuCode, and Retry refresh for a missing or replaced one, decided by the rule the Hub dashboard's rows use and confirmed in the same dialogs. A row allowing none of them SHALL have no button.

#### Scenario: Acting on a checkout
- **WHEN** the user activates `More actions for feature/alpha` beside a stopped worktree Uatu created
- **THEN** a menu labelled `Actions for feature/alpha` opens inside the dialog with `Delete worktree` and `Remove from UatuCode`, its first item focused; a running one offers only `Delete worktree`, a main checkout never offers it, and a row allowing nothing has no button
- **AND** ArrowDown and ArrowUp move and wrap, Home and End jump, and Escape or Tab closes the menu onto the button, with the switcher still open
- **AND** the button is one Tab stop in the dialog, and on touch the button and each item are at least 44px square
- **AND** Delete worktree and Remove from UatuCode open the Hub's own confirmation dialogs over the switcher; Cancel changes nothing and gives focus back to the button, and a confirmed one removes the row and leaves focus where the dialog starts it
- **AND** a live refresh, the checkout starting included, keeps the button and an open menu, whose items follow what the checkout now allows: a stopped worktree that starts while its menu is open keeps only `Delete worktree`, and an item no longer allowed when chosen opens nothing; if the refresh removes the row from the rendered list (such as no longer matching the search), the menu closes and focus stays inside the switcher
- **AND** a refresh that renames the row (a branch switched or a display name changed) relabels the button and the open menu in place, so Escape or Tab still closes the menu onto the button

#### Scenario: Retrying a missing checkout
- **WHEN** a worktree's folder is gone and the user chooses Retry refresh from its row's More actions
- **THEN** the switcher reads the Hub's list again and the row stays `Missing checkout`, with nothing recreated, its tooltip pointing to Retry refresh
- **AND** once the folder is restored outside Uatu (including resolving a `replaced` identity conflict), Retry refresh runs an authoritative identity recheck and turns the row back into a checkout that opens, focus staying on its button; when the restored checkout allows no action (running, and no worktree Uatu created), the button goes and focus moves to the row itself

#### Scenario: The checkout you are in
- **WHEN** the switcher is open in a worktree's own session
- **THEN** the worktree has no row and no More actions, so it cannot be deleted or removed from inside itself

## ADDED Requirements

### Requirement: The switcher's search preselects the first match
While the switcher's search holds text, the first row it can open SHALL be the combobox's active row, shown and announced as such, and Enter SHALL open it. Opening the switcher or clearing the search SHALL leave no row active.

#### Scenario: Enter opens the only match
- **WHEN** the user types `pay` with one checkout matching and presses Enter
- **THEN** that checkout opens, without an arrow key first
- **AND** before Enter the row is highlighted and is the search field's active descendant
