## MODIFIED Requirements

### Requirement: Touch mode shows a bottom tab bar with four surfaces
In touch mode the UI SHALL render a bottom tab bar — fixed to the bottom edge, padded by the device's bottom safe-area inset, a `<nav>` landmark holding a `role="tablist"` with `aria-selected` on the active tab — containing exactly four tabs: `Files`, `Preview`, `Chat`, and `Terminal`, followed, outside the tablist, by the switcher button whenever the switcher is offered (workspace-switcher). Exactly one tab's surface SHALL fill the viewport at a time. The bar SHALL NOT render in desktop mode.

#### Scenario: Software keyboard temporarily covers the navigation bar
- **WHEN** an input has focus and the software keyboard is visible
- **THEN** the keyboard MAY cover the bar according to platform convention
- **AND** the bar SHALL reappear when the keyboard dismisses

#### Scenario: One surface at a time
- **WHEN** the app renders in touch mode
- **THEN** the tab bar is visible above the home-indicator inset
- **AND** only the active tab's surface is visible above it

#### Scenario: Tab switching swaps surfaces
- **WHEN** the user taps the Chat tab, then the Terminal tab, and then the Preview tab
- **THEN** each tap makes that tab active (`aria-selected`) and its surface fills the viewport

#### Scenario: The switcher button is not a tab
- **WHEN** the tab bar shows the switcher button beside the four tabs
- **THEN** the button sits last, about one and a half tab cells wide with a divider before it, is never `aria-selected`, and the arrow keys that rove the tabs skip it
- **AND** activating it opens the switcher without changing the active tab

#### Scenario: The page keeps one heading whatever the tab
- **WHEN** touch mode hides the sidebar on the Preview, Chat or Terminal tab
- **THEN** the page still has exactly one `<h1>`, a visually hidden one naming the app, and the sidebar's wordmark is not a heading

### Requirement: The Files tab hosts the sidebar stack full-screen
The `Files` tab's surface SHALL be the existing sidebar pane stack rendered full-screen, with the same tree DOM and state as every other presentation of the tree — never a second tree instance. In touch mode the stack SHALL be a compact accordion: at most one pane expanded, taking the stack's remaining height, and every header one slim row whose title button toggles its pane. Desktop mode keeps its stack.

#### Scenario: Files pane controls remain usable with touch gestures
- **WHEN** the sidebar stack is used inside Files
- **THEN** the per-pane visibility menu SHALL keep working
- **AND** each pane's actions (options, hide) SHALL keep working beside its title button
- **AND** on a coarse-pointer device in desktop mode each pane's header SHALL act as its gesture surface: dragging resizes the boundary above, rather than using the thin desktop resizer strip as a finger target, and double-tapping toggles collapse as a reachable version of the small − / + button, while taps on header controls keep working

#### Scenario: Tree state is continuous across tabs
- **WHEN** the user expands a directory in the Files tab, switches to Preview, and returns
- **THEN** the expansion state is exactly as they left it
- **AND** the stack holds the visible panes (by default Change Overview and the Files tree), and selection, the filter chip and follow-mode highlighting are shared with every other presentation of the tree

#### Scenario: Tapping a pane's title expands it and folds the others
- **GIVEN** a 390×844 touch device showing Change Overview and Files, with Files expanded
- **WHEN** the user taps the Change Overview header anywhere except its actions
- **THEN** Change Overview expands into all of the stack's remaining height, and Files folds to its header row
- **AND** the Change Overview title button's `aria-expanded` reads `true` and the others read `false`
- **AND** tapping the same title again folds Change Overview, and Enter on a focused title does the same as a tap

#### Scenario: Folded headers stay slim
- **WHEN** panes are folded in touch mode
- **THEN** each header is one row 44 to 48px tall, its hairline included, and the Files header keeps its file count
- **AND** the title button's tap area is the whole header row except the header's actions and links, and it carries `aria-expanded`; the desktop − / + button is not shown

#### Scenario: The chrome in the expanded pane stays slim
- **WHEN** Files is the expanded pane in touch mode
- **THEN** the Files toolbar row is about 40px tall, its controls keeping tap boxes at least 30px tall, and the filename filter folds behind a search button until it is opened or holds a query

#### Scenario: A short screen keeps the stack for the panes
- **WHEN** the Files tab is shown on a touch screen 500px tall or less (an 844×390 phone in landscape)
- **THEN** the brand is one row at most 48px tall (a small logo, the name and the status, no build badge; the switcher is the tab bar's button), and the expanded pane keeps the rest of the tab

#### Scenario: Every pane on a very short screen
- **GIVEN** a 568×320 touch phone in landscape with all five panes shown, Files expanded
- **WHEN** the folded headers leave the expanded pane no room for its rows, with or without a media dock reserving space above the tab bar
- **THEN** the expanded pane keeps room for a few rows and the stack scrolls, so the pane's rows can be reached and tapped

#### Scenario: The expanded pane is remembered per device
- **WHEN** the user expands Change Overview on a phone and reloads
- **THEN** Change Overview is expanded and the other panes are folded
- **AND** a device with no stored choice expands Files
- **AND** the choice is kept apart from the desktop stack, whose collapsed panes and heights the accordion leaves unchanged

#### Scenario: Hiding the expanded pane expands the next one shown
- **WHEN** the expanded pane is hidden, by its hide action in touch mode or by a desktop layout that hid the pane the device would expand
- **THEN** the first pane still shown is expanded, now and after a reload, so the stack never shows only folded headers unless the reader folded the expanded pane
- **AND** showing the hidden pane again expands it

#### Scenario: A revealed pane becomes the expanded one
- **WHEN** a pane is revealed in touch mode (Search by ⇧⌘F, a pane turned on in the panels menu)
- **THEN** that pane is expanded and the others fold

#### Scenario: A pane header is the touch resize handle
- **WHEN** the user drags a pane's header vertically on a coarse-pointer device in desktop mode
- **THEN** the pane above it trades height with the dragged pane
- **AND** the new heights persist like a desktop resizer drag

#### Scenario: Double-tapping a pane header toggles its collapse
- **WHEN** the user double-taps a pane's header on a coarse-pointer device in desktop mode
- **THEN** the pane collapses (or expands, if collapsed), persisted exactly as the − / + button would
- **AND** a single tap changes nothing

### Requirement: The sidebar chrome offers the mode switch — never the tab bar
On coarse-pointer devices, in windows 900px wide or less, and in touch mode, the UI SHALL offer a single mode toggle in the sidebar header, inside Files in touch mode; coarse-pointer desktop mode adds a collapsed-sidebar rail variant. It SHALL switch touch/desktop renderings live, remain reachable at every viewport width, and persist the chosen mode per device. The tab bar SHALL contain the four surface tabs and the switcher button, never a mode control.

#### Scenario: Coarse-pointer desktop mode remains a complete and escapable desktop layout
- **WHEN** a coarse-pointer device uses desktop mode, including after iPad landscape-to-portrait rotation
- **THEN** the UI SHALL render exactly as a desktop browser: sidebar, Preview-and-Chat split work area, docked terminal, and no tab bar
- **AND** the toggle SHALL remain available at every viewport width in both modes so the device cannot be stranded without a way back

#### Scenario: Mode changes normalize the previously active surfaces
- **WHEN** the user switches modes
- **THEN** the terminal SHALL return to its stored dock and display mode
- **AND** entering desktop with Chat active SHALL open the chat panel
- **AND** entering touch SHALL land on Chat only when the user was last working in an open chat panel, otherwise Preview
- **AND** no touch-only surface promotion SHALL remain

#### Scenario: iPad flips to the desktop rendering and back
- **WHEN** a user on a coarse-pointer viewport activates the mode toggle in the Files tab, works in the desktop layout, and then activates the toggle again
- **THEN** each switch re-renders live into the full target layout
- **AND** the last chosen mode is restored after a reload

#### Scenario: The tab bar carries no mode control
- **WHEN** the tab bar renders at any viewport width
- **THEN** it contains exactly the Files, Preview, Chat, and Terminal tabs, and the switcher button when the switcher is offered
- **AND** no mode control

#### Scenario: Rotation cannot strand desktop mode
- **WHEN** a coarse-pointer device in desktop mode narrows below the wide breakpoint (e.g. iPad rotating to portrait) or collapses the sidebar
- **THEN** a mode toggle remains reachable and switches the device back to touch mode

#### Scenario: A collapsed sidebar still offers the mode toggle
- **WHEN** a coarse-pointer device is in desktop mode and the sidebar is collapsed
- **THEN** the collapsed-sidebar rail offers a variant of the mode toggle

#### Scenario: Leaving touch mode on the Chat tab keeps the conversation visible
- **WHEN** a user on the Chat tab switches to desktop mode
- **THEN** the chat panel is open beside Preview in the desktop rendering

#### Scenario: A narrow fine-pointer window can switch to touch mode
- **WHEN** a fine-pointer browser at 390×844 renders the default desktop layout, the sidebar stacked above the preview
- **THEN** the sidebar header shows the mode toggle, and activating it renders touch mode
- **AND** in touch mode the toggle stays in the Files tab's header whatever the width, so the window can return to desktop mode
- **AND** a fine-pointer window wider than 900px in desktop mode still shows no mode toggle

#### Scenario: A desktop window narrowed over a preview offers touch layout
- **WHEN** a desktop-layout window showing a document at 1440×900 is resized to 390×844 without switching layout, and no explicit desktop choice is stored
- **THEN** the preview's top stays at the viewport's top instead of below the stacked sidebar, and a small non-blocking bar asks `Narrow window: switch to touch layout?` with Switch and Not now
- **AND** the page leaves room for the bar, so the preview ends above it rather than behind it
- **AND** Switch renders touch mode; Not now, or a stored desktop choice, leaves the layout alone for the page
- **AND** Switch stores no layout choice: touch mode lasts while the window stays at phone width, widening it returns to desktop mode, and a reload renders the device's own mode; only the mode toggle stores a choice

## ADDED Requirements

### Requirement: A short touch screen's tab bar is slim
On a touch screen 500px tall or less (a phone in landscape) the bottom tab bar SHALL be a row of icons about 40px tall; each tab's tap box SHALL still be at least 44px tall, and its label SHALL stay its accessible name.

#### Scenario: A phone in landscape
- **WHEN** an 844×390 touch phone shows any surface
- **THEN** the tab bar is 40px of icons, a tap up to 4px above it still reaches the tab, and each tab is still named Files, Preview, Chat or Terminal

### Requirement: Phone-width previews use the full width
At phone widths (640px or less) the preview SHALL drop its card (no border, radius or background around the content) and pin an opaque header, and a diff SHALL use a compact line-number column, as wide as its digits, with a slimmer change bar; touch mode uses the same compact diff column at any width.

#### Scenario: A document on a phone
- **WHEN** a document or a diff is previewed at 390px wide
- **THEN** its content spans the preview's width without a surrounding card, and content scrolling under the pinned header never shows through it
- **AND** a diff's line numbers take only the width their digits need
