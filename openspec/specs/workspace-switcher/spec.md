# workspace-switcher Specification

## Purpose
Say which checkout a Hub-served workspace page works in, on touch and desktop, and let people move to another checkout or add one from a single dialog without first going back to the Hub's own pages.

## Requirements

### Requirement: The switcher names where you work
The switcher SHALL name the checkout the page works in: its branch for a Git checkout (`Detached HEAD` or `Branch unknown` when that is the fact, never a guess) or its display name for a workspace outside any repository. It SHALL be offered whenever the page is served by a Hub, and be absent otherwise.

#### Scenario: Touch mode's switcher button
- **WHEN** a Hub-served workspace on `feat/switcher` in repository `uatu` is shown on a 390×844 touch phone
- **THEN** the bottom bar's last control, about one and a half tab cells wide with a divider before it, shows a branch glyph over `feat/switcher`, its name cut in the middle when long
- **AND** it is a button outside the tablist: it never reads as selected, the arrow keys that rove the four tabs skip it, and it is one Tab stop after the tabs
- **AND** its accessible name reads like `Switch. Working in uatu, feat/switcher. 1 workspace awaiting your reply.`
- **AND** it carries the attention badge under the existing badge rules, its face dims while the session is stopped, and it is present on every tab

#### Scenario: A phone in landscape
- **WHEN** the same page is shown on an 844×390 touch phone
- **THEN** the button puts the glyph, the checkout's name and the attention count on one line in the slim bar, and a tap at its centre reaches it

#### Scenario: Desktop's chip
- **WHEN** the same workspace is shown in desktop mode
- **THEN** the sidebar header's chip shows the branch glyph with the session's liveness dot and `feat/switcher`, with the same accessible name as the touch button
- **AND** activating it opens the switcher

#### Scenario: The collapsed sidebar's rail
- **WHEN** the same workspace is shown in desktop mode with the sidebar collapsed to its rail
- **THEN** the rail carries a branch-glyph button with the chip's accessible name and attention badge, which opens the same switcher beside the rail and takes focus back when it closes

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

### Requirement: The switcher is one dialog with a status card, search, Checkouts and a footer
Activating the switcher SHALL open one labelled modal dialog titled `Switch`: a full-height sheet on touch and a panel under the chip on desktop, with the same sections, words and order. From top to bottom it SHALL hold a status card, one search field, **Checkouts** and a footer with `Hub dashboard` and `Settings`; Checkouts SHALL fold away, heading and all, while it has no row to show and no **+ New** to carry. It MUST NOT offer Sign out.

#### Scenario: The status card
- **WHEN** the switcher opens on `uatu · feat/switcher`
- **THEN** the card reads `Working in uatu · feat/switcher`
- **AND** while the current session is stopped the card reads `Working in … · Stopped` with Start, which starts the session in place without navigating, reads `Starting…` until the session reports running (or the live-channel confirmation wait times out so recovery stays possible), and starts nothing more when pressed again meanwhile
- **AND** when the current checkout is missing or replaced, the card names that in place of `Stopped` (`Missing checkout`, `Missing folder` or `Identity conflict`) and offers no Start
- **AND** on a phone a repository name too long for the card is cut on its own, and the branch and that state stay whole

#### Scenario: One search
- **WHEN** the user types `feat` in the search field
- **THEN** the status card folds away and Checkouts shows only rows whose name, display name, stable id, branch, line-2 path (whole, not its shown tail), state or repository match, under their repository headings
- **AND** when nothing matches the section folds away, and clearing the field brings the status card and every row back
- **AND** on touch the field is not focused on open, so the keyboard does not cover the list; on desktop focus starts in it
- **AND** on touch the open sheet fits the visible viewport, so once the field is focused the software keyboard covers none of its rows

#### Scenario: Keyboard and screen readers
- **WHEN** focus is in the search field
- **THEN** it is a combobox over the Checkouts listbox: ArrowDown and ArrowUp move the active row and wrap at both ends, Enter activates it, and Escape closes the dialog (or an open row/worktree menu inside it) without acting on surfaces behind it such as the document Outline or the touch Terminal tab, with focus returned to the control that opened it
- **AND** Tab and Shift+Tab stay inside the dialog while it is open
- **AND** while it is open, the find shortcuts (⌘F, ⇧⌘F, ⌘G and their Ctrl forms, and UatuCode Desktop's, which reach the page through its host bridge) and the terminal's (Ctrl/⌘+` and its Shift form, which toggle the terminal, switch to the touch Terminal tab or split) do not act on the surfaces behind it
- **AND** opening it closes a popover left open behind it (Files options), so nothing sits above the dialog
- **AND** each repository group is a labelled group, each row is named by both its lines and its state in words plus what Enter does, and no state relies on colour alone
- **AND** the Checkouts listbox owns only its rows (options) and repository groups; each row's More actions button is a control outside it, shown at the row's right end and reached by Tab in row order
- **AND** every control in the dialog has a tap box at least 44px tall on touch

#### Scenario: A narrow desktop window
- **WHEN** the switcher opens in desktop mode in a window 390px wide, from the chip or from the collapsed sidebar's rail
- **THEN** the panel stays whole inside the viewport, its left edge moved in from its anchor as far as it needs

#### Scenario: Landscape phone
- **WHEN** the switcher opens on an 844×390 touch phone
- **THEN** it fills the screen in two columns: the status card, search and footer on the left and the list on the right, rows keeping their two lines; the list scrolls and the sheet itself does not
- **AND** with the software keyboard up the sheet fits the short visible viewport: the status card and footer fold away, and the list ends above the keyboard with its last row reachable

#### Scenario: A Hub with nothing else to list
- **WHEN** the switcher opens on a Hub whose only workspace is the current one, a plain folder outside any repository
- **THEN** it holds the status card, the search field and the footer, with no Checkouts heading over an empty list

#### Scenario: Sign out stays on the Hub's pages
- **WHEN** the user wants to sign out from a workspace
- **THEN** the switcher's footer offers Hub dashboard and Settings, and Sign out is on those pages

### Requirement: Checkout rows show what helps you choose
**Checkouts** SHALL list every Hub workspace except the current one, which the status card names, ordered by who needs you. Each row SHALL have at most two lines, and tapping it SHALL go to its checkout. The heading SHALL carry **+ New** when the current repository can host worktrees. When the checkouts belong to more than one repository, they SHALL be grouped under compact repository headings; with one repository there SHALL be no heading.

#### Scenario: Two lines and an order
- **WHEN** the switcher lists other checkouts
- **THEN** line 1 is the checkout's name: the repository for a main checkout, the branch for a worktree, the display name otherwise
- **AND** line 2, muted, is the branch unless line 1 already is the branch; then, when another workspace has the same name (for a worktree, another of its repository's), the shortest tail of the workspace's path that the others do not share (`…/work/api`; the whole path in the row's accessible name), or its stable id when no path is known; then one state
- **AND** on a 390px phone a long branch or path is cut on its own and the state word stays whole, so `Awaiting you` never reads as idle
- **AND** rows are ordered awaiting you, working, finished, idle, stopped, then unavailable; without headings, that order runs across the repository's checkouts and plain folders alike

#### Scenario: Checkouts of two repositories
- **WHEN** the switcher opens in `atlas · main` and the Hub also has `atlas`'s worktrees `feature/alpha` and `fix/pane-heights` and the repository `beacon` with its worktree `feat/search`
- **THEN** Checkouts shows a group headed `atlas` holding `feature/alpha` and `fix/pane-heights`, then a group headed `beacon` holding `beacon` and `feat/search`, each group a labelled group named by its repository
- **AND** each heading is the repository's name, small and muted, and sticks to the top of the scrolling list while its group's rows pass under it
- **AND** the current repository's group comes first, the others follow by name, and folders outside any repository come last under `Other folders`; within a group the rows keep their two lines and their order by who needs you, and no row repeats its repository on line 2
- **AND** the current checkout's repository counts even without another row of its own, so a list of only `beacon`'s checkouts still has its heading
- **AND** folders outside any repository never count as a repository, so one repository and a plain folder have no headings
- **AND** when a Hub list refresh (such as another repository being registered or forgotten, or a same-name repository adding path detail) turns the list from flat to grouped or back while the switcher is open, every row and its clickable link stay the same element and live layout shifts wait for an in-flight pointer press to release, so a press on a row is not lost; on release the whole dialog catches up, so a section the refresh emptied folds and the search's `aria-expanded` follows
- **AND** typing `beacon` in the search lists that repository's checkouts under their heading

#### Scenario: Repositories that share a name
- **WHEN** two repositories in the list share the name `atlas`, at `/home/me/work/atlas` and `/home/me/play/atlas`
- **THEN** each heading adds the shortest tail of its path that the other does not share (`atlas · …/work/atlas`, `atlas · …/play/atlas`), so the two differ even on a 390px phone
- **AND** when the shared name is too long for the heading, the name is cut and the tail stays whole
- **AND** each group's accessible name and the heading's tooltip carry the whole path

#### Scenario: States on line 2
- **WHEN** other checkouts await the user, work, finished, are stopped, are missing, or conflict
- **THEN** line 2's state reads `Awaiting you` (amber), `Working` (with a spinner in place of the status dot), `Finished`, `Stopped` (with a hollow dot), `Missing checkout` / `Missing folder`, or `Identity conflict`, and an idle running checkout carries no state word
- **AND** a missing or conflicting checkout cannot be opened; its More actions offer Retry refresh and Remove from Uatu

#### Scenario: Going to another checkout
- **WHEN** the user taps a running checkout's row
- **THEN** the page navigates to that checkout's stable session URL; a stopped one is started first (`Starting…` on its row), and a locked credential routes to the Hub's start flow
- **AND** a modified click or middle click keeps the link's open-elsewhere behaviour
- **AND** leaving the page closes the switcher, so the browser's Back to a page kept in its back/forward cache does not show the sheet still open over it

#### Scenario: Creating a worktree
- **WHEN** the user activates **+ New** in the Checkouts heading
- **THEN** the worktree menu opens (New branch / worktree, Existing branch, Register worktree…) for the current repository
- **AND** after creation the user stays where they are, and the existing confirmation offers Open

#### Scenario: Privacy of other workspaces
- **WHEN** other workspaces report activity
- **THEN** their rows show states only, never conversation content or titles

### Requirement: Each checkout row offers its actions
Beside each Checkouts row, a More actions button SHALL offer what the Hub's state allows for that checkout: Delete worktree, Remove from Uatu, and Retry refresh for a missing or replaced one, decided by the rule the Hub dashboard's rows use and confirmed in the same dialogs. A row allowing none of them SHALL have no button.

#### Scenario: Acting on a checkout
- **WHEN** the user activates `More actions for feature/alpha` beside a stopped worktree Uatu created
- **THEN** a menu labelled `Actions for feature/alpha` opens inside the dialog with `Delete worktree` and `Remove from Uatu`, its first item focused; a running one offers only `Delete worktree`, a main checkout never offers it, and a row allowing nothing has no button
- **AND** ArrowDown and ArrowUp move and wrap, Home and End jump, and Escape or Tab closes the menu onto the button, with the switcher still open
- **AND** the button is one Tab stop in the dialog, and on touch the button and each item are at least 44px square
- **AND** Delete worktree and Remove from Uatu open the Hub's own confirmation dialogs over the switcher; Cancel changes nothing and gives focus back to the button, and a confirmed one removes the row and leaves focus where the dialog starts it
- **AND** a live refresh, the checkout starting included, keeps the button and an open menu, whose items follow what the checkout now allows: a stopped worktree that starts while its menu is open keeps only `Delete worktree`, and an item no longer allowed when chosen opens nothing; if the refresh removes the row from the rendered list (such as no longer matching the search), the menu closes and focus stays inside the switcher
- **AND** a refresh that renames the row (a branch switched or a display name changed) relabels the button and the open menu in place, so Escape or Tab still closes the menu onto the button

#### Scenario: Retrying a missing checkout
- **WHEN** a worktree's folder is gone and the user chooses Retry refresh from its row's More actions
- **THEN** the switcher reads the Hub's list again and the row stays `Missing checkout`, with nothing recreated, its tooltip pointing to Retry refresh
- **AND** once the folder is restored outside Uatu (including resolving a `replaced` identity conflict), Retry refresh runs an authoritative identity recheck and turns the row back into a checkout that opens, focus staying on its button; when the restored checkout allows no action (running, and no worktree Uatu created), the button goes and focus moves to the row itself

#### Scenario: The checkout you are in
- **WHEN** the switcher is open in a worktree's own session
- **THEN** the worktree has no row and no More actions, so it cannot be deleted or removed from inside itself

### Requirement: A Hub session page remembers where you are
While a Hub-served workspace page is shown, it SHALL remember its location for the Hub's Back control (hub-dashboard), per device and Hub user, in the local storage the Hub's pages share: the workspace's slug and registered folder, the in-app path with its query and fragment, and a label naming the workspace and what is open. It MUST NOT store secrets.

#### Scenario: When the location is written
- **WHEN** the page is shown or comes back into view, moves within the app (Back and Forward included), or is left while in view
- **THEN** it writes its current location
- **AND** it never writes as it is hidden, so a page going into a background tab does not overwrite the one coming to the front, whichever event comes first; nothing is written outside a Hub
- **AND** it stays bound to the registration that served the page from HTML serve time (`<meta name="uatu-hub-path">`): if another tab forgets it and reuses its slug for a different folder even before the first `/api/hub/state` read, the stale tab never overwrites Back with the replacement
- **AND** opening a stopped registered workspace directly also remembers its location while shown, and valid session URLs without a trailing slash (such as `/s/atlas?commit=<sha>`) are accepted too

#### Scenario: An open Hub page follows the remembered location
- **WHEN** Settings, the dashboard or Add workspace is already open in one tab and another tab remembers a new location
- **THEN** its Back control names the new location without a reload, at once or when the tab comes back into view

#### Scenario: A document
- **WHEN** the reader leaves workspace `uatu` while `docs/hub.md` is open
- **THEN** the label is `uatu · docs/hub.md` and the location keeps the document's path, query and fragment
- **AND** a commit preview is labelled `uatu · commit <short sha>`, and the workspace's root alone is labelled by the workspace name
- **AND** a fragment stays with its own document: when Follow moves the preview to another document, the URL and the remembered location drop the previous document's fragment

#### Scenario: Another Hub user on the same device
- **WHEN** a different Hub user signs in on the same browser
- **THEN** that user does not see the first user's remembered location
