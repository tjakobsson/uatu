## MODIFIED Requirements

### Requirement: The Files tab hosts the sidebar stack full-screen
The `Files` tab's surface SHALL be the existing sidebar pane stack rendered full-screen, with the same tree DOM and state as every other presentation of the tree — never a second tree instance. In touch mode the stack SHALL be a compact accordion: at most one pane expanded, taking the stack's remaining height (a summary such as the Pull request pane takes only what its content needs), and every header one slim row whose title button toggles its pane. Desktop mode keeps its stack.

#### Scenario: Files pane controls remain usable with touch gestures
- **WHEN** the sidebar stack is used inside Files
- **THEN** the per-pane visibility menu SHALL keep working
- **AND** each pane's actions (refresh, browse, options, hide) SHALL keep working beside its title button
- **AND** on a coarse-pointer device in desktop mode each pane's header SHALL act as its gesture surface: dragging resizes the boundary above, rather than using the thin desktop resizer strip as a finger target, and double-tapping toggles collapse as a reachable version of the small − / + button, while taps on header controls keep working

#### Scenario: Tree state is continuous across tabs
- **WHEN** the user expands a directory in the Files tab, switches to Preview, and returns
- **THEN** the expansion state is exactly as they left it
- **AND** the stack holds the visible panes (by default Change Overview and the Files tree, with Pull request above them when GitHub data is offered), and selection, the filter chip and follow-mode highlighting are shared with every other presentation of the tree

#### Scenario: Tapping a pane's title expands it and folds the others
- **GIVEN** a 390×844 touch device showing Change Overview and Files, with Files expanded
- **WHEN** the user taps the Change Overview header anywhere except its actions
- **THEN** Change Overview expands into all of the stack's remaining height, and Files folds to its header row
- **AND** the Change Overview title button's `aria-expanded` reads `true` and the others read `false`
- **AND** tapping the same title again folds Change Overview, and Enter on a focused title does the same as a tap

#### Scenario: The Pull request pane takes what its content needs
- **GIVEN** a 390×844 touch device showing Pull request, Change Overview and Files, with Files expanded
- **WHEN** the user taps the Pull request header anywhere except its actions
- **THEN** Pull request expands, as tall as its content up to all of the stack's remaining height, and Change Overview and Files fold to their header rows right under it

#### Scenario: A viewed pull request's file opens in Preview
- **WHEN** a pull request is viewed and the user taps a file in the Files tab's pull request scope
- **THEN** the Preview tab comes forward on that file's pull request file view, in the shared view mode, with the Viewing strip above it

#### Scenario: A folded Pull request header says what it holds
- **WHEN** the Pull request pane is folded in touch mode
- **THEN** its header reads like `#642 · Review required`

#### Scenario: The Pull request pane stays usable on a short screen
- **WHEN** Pull request is the expanded pane in touch mode
- **THEN** its pinned top row is at most 40px tall, its actions keeping 44px tap boxes
- **AND** on a touch phone in landscape its body keeps at least 140px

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
