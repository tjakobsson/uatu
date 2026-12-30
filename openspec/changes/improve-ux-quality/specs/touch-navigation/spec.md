## MODIFIED Requirements

### Requirement: Touch surfaces stay inside the usable area
In touch mode, every control and every line of content the user must read or operate SHALL stay inside the usable area: the layout viewport minus the device's safe-area insets on all four edges. This applies to the four surfaces and to everything that opens over them: sheets, dialogs, popovers, menus, viewers, notices and the find bar. Backgrounds MAY extend under system UI. The requirement SHALL hold for any combination of insets, including a single wide inset on one side.

#### Scenario: The configuration sheet clears a side status column
- **WHEN** the installed app runs on a 466 by 678 viewport with an 84 px right inset and a 34 px bottom inset, and the user opens the chat configuration sheet
- **THEN** the sheet's title, Close button, search field, model rows and footer controls all sit left of the inset
- **AND** every one of them can be tapped

#### Scenario: The configuration sheet clears the status column on the unfolded display
- **WHEN** the installed app runs on a 951 by 669 viewport with an 84 px right inset and the user opens the chat configuration sheet
- **THEN** the Close button and the search field sit left of the inset

#### Scenario: Overlays clear a side inset
- **WHEN** the same viewport shows the image viewer, the aside dialog, the action confirmation, the diagram viewer, the worktree dialog, the files options popover, the outline panel, the workspace switcher, or the stale-client notice
- **THEN** the overlay's controls and text sit inside the usable area

#### Scenario: The find bar under the status cluster
- **WHEN** Preview's find bar is open on a display with a status cluster, at the usual text size or twice it, with the document at its top or scrolled
- **THEN** the bar hangs below the cluster's lower edge with the surface's width, and none of its controls is beside or under the cluster

#### Scenario: The shell output window beside a rail
- **WHEN** the shell output window opens in touch mode with the tabs as a rail in a left or a right inset
- **THEN** the window ends at the rail and its output starts at the window's own edge, with no padding for the inset the rail is in

#### Scenario: The configuration sheet over a keyboard beside the status cluster
- **WHEN** the unfolded display in portrait shows the chat configuration sheet with the keyboard up for its search field, and the visible area is too short for the sheet's rows
- **THEN** the sheet starts at the bottom of the top inset and its Close button is not under the status cluster

#### Scenario: The terminal's session sheet beside a rail
- **WHEN** the folded display shows the terminal's session sheet with the tabs as a rail in the right inset
- **THEN** the sheet ends at the rail and each row's Kill button can be tapped

#### Scenario: The end of the terminal transcript beside a rail
- **WHEN** the terminal's transcript is scrolled to its end on a display whose tabs are in a side rail
- **THEN** its last line is above the Done footer

#### Scenario: The viewer's controls on a page that rests below scale 1
- **WHEN** the image viewer opens on a 621 by 904 viewport that rests at 0.75 with an 84 point right inset
- **THEN** its toolbar and its caption are centred in the usable area
- **AND** they keep the margins from its top and bottom that they have on a page at scale 1

#### Scenario: A dialog on the Hub's pages
- **WHEN** the Add workspace page shows its Create workspace dialog on a 621 by 904 viewport with a 112 px right inset
- **THEN** the dialog and its buttons sit left of the inset, centred in the usable area

#### Scenario: A dialog opened from a pane in a split
- **WHEN** Chat is in a split and the aside dialog or the action confirmation opens
- **THEN** it clears the screen's insets as it does with Chat alone: below the top inset in a stacked split, and centred left of the status column side by side

#### Scenario: Each surface clears a side inset
- **WHEN** the same viewport shows Files, Preview, Chat, or Terminal
- **THEN** no header, row action, composer control, or terminal column sits under the inset

#### Scenario: A device with no insets gains no gaps
- **WHEN** touch mode runs where every safe-area inset is zero
- **THEN** surfaces and overlays reach the viewport edges as they do today

#### Scenario: Insets on a page that rests below scale 1
- **WHEN** the device reports an 84 point right inset and a 34 point bottom inset and the page rests at scale 0.75
- **THEN** the usable area ends 112 CSS px from the right edge and 45 CSS px from the bottom edge
- **AND** desktop mode pads by the same amounts

#### Scenario: Preview clears the status area
- **WHEN** Preview is the active tab on a viewport with a top inset and a right inset
- **THEN** the preview header and its buttons sit below the top inset and left of the right inset
- **AND** the document's text does not show through the status area while it scrolls

#### Scenario: The switcher clears a status column in portrait
- **WHEN** the switcher opens on a viewport taller than 500 px with a right inset
- **THEN** its close button, status card, search field and rows sit left of the inset

#### Scenario: The switcher over a keyboard under a tall top inset
- **WHEN** the switcher's search has the keyboard up and the sheet, which starts under the top inset, is left with less than 280 px
- **THEN** its status card and footer fold away, however tall the visible area above the keyboard is
- **AND** a row of the list shows whole above the keyboard

#### Scenario: A long build identifier in the switcher's footer
- **WHEN** the switcher's footer names a build whose branch name has no place to break and is wider than the sheet
- **THEN** the identifier wraps inside the footer and its commit is on screen

#### Scenario: Preview alone with Source and Rendered both open
- **WHEN** Preview is the only surface showing in touch mode and its own layout shows Source and Rendered together, side by side or stacked
- **THEN** the two panes fill the room between Preview's header and the tab bar, each scrolls its own text, and the page behind does not scroll
- **AND** the layout chooser in the header is not covered and a tap reaches it

### Requirement: Typing gives the transcript the room
While a keyboard in Chat would leave the transcript under 240 CSS px, the conversation header SHALL hide and the transcript SHALL reach the top of the visible area, fading under the top inset. The header SHALL stay while its rename form or the status line under it shows. The composer, Send and attachments SHALL stay visible. When the keyboard dismisses, the header SHALL return and the transcript SHALL keep its place relative to its last message. The draft and the conversation SHALL NOT change.

#### Scenario: Unfolded iPhone Duo in landscape
- **WHEN** the chat composer has focus on a 951 by 669 viewport with a 73 px top inset and 389 px visible above the keyboard
- **THEN** the conversation header is hidden
- **AND** the transcript is at least 240 px tall

#### Scenario: Room to spare
- **WHEN** the keyboard is open and the transcript has 240 px or more with the header showing
- **THEN** the header stays

#### Scenario: Renaming the conversation
- **WHEN** the rename form is open with the keyboard up and the transcript is left with less than 240 px
- **THEN** the conversation header stays, with the form under it and clear of the top inset
- **AND** once the form is closed, typing in the composer hides the header as before

#### Scenario: An empty conversation
- **WHEN** the composer of a conversation with no messages has focus on a 390 by 844 installed app with a 47 point top inset and 380 px visible above the keyboard
- **THEN** the conversation header stays, clear of the top inset
- **AND** the line asking for a first message stays under it
- **AND** the composer and its send control are above the keyboard

#### Scenario: A short conversation and the day's label
- **WHEN** the header has yielded over a conversation of one question and its reply on a phone with a 47 point top inset
- **THEN** the day's label and the question start below the top inset, as they did below the header
- **AND** in a long conversation read at its latest message, its text runs under the top inset and the pinned day's label stays below it

#### Scenario: Finding in Chat
- **WHEN** Find is opened in Chat in touch mode
- **THEN** the find bar hangs under the conversation header, clear of the top inset, the status cluster and a side rail's inset
- **AND** with the keyboard up and the transcript left with less than 240 px, the header stays, and one that had yielded comes back
- **AND** once Find is closed, typing in the composer hides the header as before

#### Scenario: The keyboard dismisses
- **WHEN** the user dismisses the keyboard after typing a draft
- **THEN** the conversation header returns
- **AND** the draft is still in the composer

#### Scenario: An ordinary phone
- **WHEN** the same condition is met on a phone with no fold
- **THEN** the same rule applies

#### Scenario: The prompt rail over a short transcript
- **WHEN** a conversation with twelve prompts is typed in on a 669 by 951 point display with an 82 point top inset and the keyboard leaves 390 px
- **THEN** the prompt rail starts below the top inset and ends above the composer, clear of the status cluster
- **AND** it scrolls by whole dots, each at its full height, still under the one before and taking a tap, with the dot of the prompt being read in view
- **AND** with the keyboard closed the rail is centred on the surface as before

### Requirement: The active tab persists per device
The active tab SHALL default to `Preview` on first use and SHALL persist per device, restoring on reload and when the workspace's root is opened. Opening a document's address SHALL show `Preview`. Restoring the Terminal tab at boot SHALL follow the terminal's existing restore semantics (no PTY auto-spawn beyond what the persisted terminal state already implies, and no focus steal).

#### Scenario: Reload lands on the last tab
- **WHEN** the user was on the Files tab and reloads
- **THEN** the app boots into touch mode with the Files tab active

#### Scenario: A document's address shows Preview
- **WHEN** the last tab was Chat and the user opens a link to a document of the workspace, including through the Hub's login page
- **THEN** the Preview tab is active and shows that document
- **AND** a reload keeps the tab that is then active

#### Scenario: Returning from a Hub page keeps the last tab
- **WHEN** the user follows the Hub's link back to where they were in the workspace
- **THEN** the last tab is active

### Requirement: Touch mode shows a tab bar with four surfaces
In touch mode the UI SHALL render a tab bar: a `<nav>` landmark holding a `role="tablist"` with `aria-selected` on the active tab, containing exactly four surface tabs, `Files`, `Preview`, `Chat`, and `Terminal`. Exactly one tab SHALL be active at a time. The bar SHALL NOT render in desktop mode.

#### Scenario: Without a wide side inset the bar takes the bottom edge
- **WHEN** the tab bar renders and the device reports no side inset wide enough to hold the tabs
- **THEN** the bar sits along the bottom edge, padded by the device's bottom safe-area inset

#### Scenario: A wide side inset holds the bar
- **WHEN** the tab bar renders and the device reports a side inset wide enough to hold the tabs
- **THEN** the bar renders as a side rail as the side-rail requirement describes

#### Scenario: The active surface fills the area left by the bar
- **WHEN** a tab is active and the viewport is not roomy or the split is off
- **THEN** that tab's surface fills the usable area left by the bar

#### Scenario: The split shows Preview beside the active surface
- **WHEN** the viewport is roomy and the split is on
- **THEN** Preview is shown beside the active tab's surface

#### Scenario: The switcher button follows the tabs
- **WHEN** the switcher is offered (workspace-switcher)
- **THEN** the switcher button follows the tabs, outside the tablist

#### Scenario: Software keyboard temporarily covers the navigation bar
- **WHEN** an input has focus and the software keyboard is visible
- **THEN** the keyboard MAY cover the bar according to platform convention
- **AND** the bar SHALL reappear when the keyboard dismisses

#### Scenario: One surface at a time
- **WHEN** the app renders in touch mode on a viewport that is not roomy
- **THEN** the tab bar is visible above the home-indicator inset
- **AND** only the active tab's surface is visible above it

#### Scenario: Tab switching swaps surfaces
- **WHEN** the user taps the Chat tab, then the Terminal tab, and then the Preview tab
- **THEN** each tap makes that tab active (`aria-selected`) and its surface is shown
- **AND** exactly one tab is selected after each tap

#### Scenario: The switcher button is not a tab
- **WHEN** the tab bar shows the switcher button beside the four tabs
- **THEN** the button sits last with a divider before it, is never `aria-selected`, and the arrow keys that rove the tabs skip it
- **AND** in a bottom bar it is about one and a half tab cells wide
- **AND** activating it opens the switcher without changing the active tab

#### Scenario: The page keeps one heading whatever the tab
- **WHEN** touch mode hides the sidebar on the Preview, Chat or Terminal tab
- **THEN** the page still has exactly one `<h1>`, a visually hidden one naming the app, and the sidebar's wordmark is not a heading

#### Scenario: The bar follows the software keyboard, not the focus
- **WHEN** a text field in Chat has the focus and no software keyboard is showing, for example with a hardware keyboard, after a message is sent, or once the keyboard is dismissed
- **THEN** the bar or side rail is visible, and the composer stands clear of it
- **AND** it hides only while a software keyboard covers part of the page

#### Scenario: The tabs and their surfaces for assistive technology
- **WHEN** the bar or rail shows, with one surface or a split
- **THEN** each tab names its surface with `aria-controls`, and each surface on screen, both in a split, is a tab panel labelled by its tab
- **AND** the tablist is one Tab stop, on the active tab, and the arrow keys, Home and End move within it
- **AND** in desktop mode the surfaces are no tab panels and keep their landmarks

#### Scenario: Tab labels are legible
- **WHEN** the bar shows its labels on a phone
- **THEN** each label is at least 11 points and stays inside its tab at a width of 320 CSS pixels

#### Scenario: Secondary labels in the dark theme
- **WHEN** the dark theme shows Preview in touch mode
- **THEN** the inactive tabs, file path, file type and file facts have at least 7:1 contrast against their backgrounds
- **AND** the active and companion tab labels and the Split label have at least 4.5:1 contrast

#### Scenario: Labels on a short screen
- **WHEN** the bar shows in a viewport at most 500px high
- **THEN** it is 40px high, and at 600px of width or more each label stands beside its icon
- **AND** in a narrower one the icons stand alone and the labels stay the tabs' names

### Requirement: UI mode defaults by pointer type and persists per device
The client SHALL resolve a UI mode — `touch` or `desktop` — at boot and stamp it on the document root: a per-device stored override wins when present; otherwise coarse-pointer devices (iPhone AND iPad) default to `touch` and fine-pointer devices to `desktop`.

#### Scenario: Live mode switching changes layout without removing coarse-pointer input
- **WHEN** a client renders or switches UI mode
- **THEN** layout SHALL be keyed on the mode, while the terminal's keybar and the text-size controls SHALL show in touch mode with any pointer and in both modes on coarse-pointer devices
- **AND** touch gestures (scroll routing, a pane header's drag and double tap) SHALL depend on the pointer, not on the mode
- **AND** switching modes SHALL take effect live without a page reload and SHALL persist per device

#### Scenario: The way back to the desktop layout
- **WHEN** touch mode is on, on any tab of a workspace served by a Hub
- **THEN** the workspace switcher's footer offers the Files tab's `Switch to desktop layout` too, and using it closes the switcher with focus on the control that opens it in the desktop layout

#### Scenario: iPad defaults to touch mode
- **WHEN** the app boots on a coarse-pointer tablet with no stored mode override
- **THEN** the UI renders in touch mode with the bottom tab bar

#### Scenario: Desktop browsers are untouched
- **WHEN** the app boots on a fine-pointer device with no stored override
- **THEN** the UI renders the desktop layout with no tab bar and no mode chrome

#### Scenario: Override survives reload
- **WHEN** a coarse-pointer device has switched to desktop mode and reloads
- **THEN** the UI boots straight into the desktop layout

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

#### Scenario: One slim row above the panes
- **WHEN** the Files tab is shown on a 390×844 phone or a folded iPhone Duo
- **THEN** the small logo, the connection status, Panes, Desktop, Follow and a search button share one row at most 48px tall, each control at least 44px both ways, without the build badge
- **AND** Panes, Desktop and search carry their word under the icon
- **AND** the row adds the app's name and then puts the buttons' words beside their icons as its width allows, and wraps where a 320px screen or larger text asks for it
- **AND** the search button is hidden while the Search pane is shown, so search is offered once

#### Scenario: A short screen keeps the stack for the panes
- **WHEN** the Files tab is shown on a touch screen 500px tall or less (an 844×390 phone in landscape)
- **THEN** the brand is one row at most 48px tall (a small logo, the name and the status, no build badge; the switcher is the tab bar's button), and the expanded pane keeps the rest of the tab

#### Scenario: Folded headers share a row on a short, wide screen
- **WHEN** the Files tab is shown at least 600px wide and at most 700px tall, as on a folded iPhone Duo in landscape, and not in a side-by-side split
- **THEN** every pane's header, the expanded one's too, stands in one row above the expanded pane's content, which takes the height they save, and the headers wrap when they do not fit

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
- **THEN** the pane open before it is expanded, else Files, else the first pane still shown, now and after a reload, so the stack never shows only folded headers unless the reader folded the expanded pane
- **AND** showing the hidden pane again expands it

#### Scenario: A revealed pane becomes the expanded one
- **WHEN** a pane is revealed in touch mode (Search by ⇧⌘F, a pane turned on in the panels menu)
- **THEN** that pane is expanded and the others fold

#### Scenario: Search left empty gives way to Files
- **WHEN** Search is the expanded pane with no query and the user leaves the Files tab and comes back, or reloads
- **THEN** Files is expanded, so the tab shows files
- **AND** Search with a query stays expanded

#### Scenario: A pane header is the touch resize handle
- **WHEN** the user drags a pane's header vertically on a coarse-pointer device in desktop mode
- **THEN** the pane above it trades height with the dragged pane
- **AND** the new heights persist like a desktop resizer drag

#### Scenario: Double-tapping a pane header toggles its collapse
- **WHEN** the user double-taps a pane's header on a coarse-pointer device in desktop mode
- **THEN** the pane collapses (or expands, if collapsed), persisted exactly as the − / + button would
- **AND** a single tap changes nothing

### Requirement: The rail keeps the tab bar's controls
As a rail, each tab SHALL keep a touch target of at least 44 by 44 points, its label, its selected state and its badges. The switcher button and the split control SHALL sit in the rail below the tabs, in the order the bottom bar gives them. On a screen 500 CSS px tall or less the rail's cells SHALL shrink to their 44-point minimum.

#### Scenario: The rail keeps the tab contract
- **WHEN** the tab bar renders as a rail
- **THEN** it has `role="tablist"` with a vertical orientation, one selected tab, and the same arrow-key, Home and End navigation
- **AND** the Terminal unseen-output dot and the Chat attention mark still show, the dot in the colour that marks a running terminal elsewhere
- **AND** while the dot shows, the tab's accessible name says that the terminal has new output
- **AND** the switcher button stays outside the tablist and the arrow keys skip it

#### Scenario: A short screen
- **WHEN** the rail renders on a screen 500 CSS px tall or less
- **THEN** each of its cells is 44 px tall
- **AND** each tab shows its label under its icon, inside its cell
- **AND** every tab and the switcher button sit above the bottom inset

#### Scenario: The rail beside the terminal
- **WHEN** the terminal is the surface beside the rail, in the light or the dark theme
- **THEN** the rail, the status area above it and the glass below keep the theme's own ground and colours, as the bottom bar does and as beside any other surface, each label at a contrast of at least 4.5 to 1
- **AND** the terminal's dark ground ends where the rail starts

### Requirement: Content stays clear of a rounded corner that no inset covers
In an installed app on a device that reports a safe-area inset, where a top corner has a top inset under 18 points and a side inset under 16, the usable area SHALL start 18 points below the top edge. A display under 600 points on its short side SHALL start 22 points below, in landscape only. Surfaces and what opens over them SHALL keep controls and text below it; backgrounds MAY run to the edge. Elsewhere the top of the usable area SHALL be the top inset alone.

#### Scenario: Unfolded iPhone Duo in landscape, installed app
- **WHEN** the installed app runs on a 951 by 669 point display with an 84 point right inset, a 34 point bottom inset and no top or left inset
- **THEN** each surface's first control and first line of text sit at least 18 points below the top edge
- **AND** each surface's background reaches the top edge

#### Scenario: The same display in a browser tab
- **WHEN** a browser tab shows the app on that display
- **THEN** the surfaces start at the top of the page

#### Scenario: Folded iPhone Duo
- **WHEN** the installed app runs on the 466 by 678 point cover display in portrait
- **THEN** the surfaces start at the top of the screen

#### Scenario: Folded iPhone Duo in landscape
- **WHEN** the installed app runs on the cover display in landscape, where either top corner may be the round one
- **THEN** each surface's first control and first line of text sit at least 22 points below the top edge

#### Scenario: A phone in landscape
- **WHEN** the installed app runs with a 59 point inset on both sides and no top inset
- **THEN** the surfaces start at the top of the screen

### Requirement: The sidebar chrome offers the mode switch — never the tab bar
On coarse-pointer devices, in windows 900px wide or less, and in touch mode, the UI SHALL offer a single mode toggle in the sidebar header, inside Files in touch mode. The toggle SHALL switch touch/desktop renderings live, remain reachable at every viewport width, and persist the chosen mode per device. The tab bar SHALL contain the four surface tabs, the switcher button and, on a roomy viewport, the split control. It SHALL never contain a UI-mode control.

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
- **THEN** its tabs are exactly Files, Preview, Chat, and Terminal
- **AND** the only other controls it may hold are the switcher button, when the switcher is offered, and the split control, on a roomy viewport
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
- **WHEN** a fine-pointer browser at 390×844 renders the default desktop layout, with the sidebar as its rail
- **THEN** the rail, and the header of the drawer it opens, show the mode toggle, and activating it renders touch mode
- **AND** in touch mode the toggle stays in the Files tab's header whatever the width, so the window can return to desktop mode
- **AND** a fine-pointer window wider than 900px in desktop mode still shows no mode toggle

#### Scenario: A desktop window narrowed over a preview offers touch layout
- **WHEN** a desktop-layout window showing a document at 1440×900 is resized to 390×844 without switching layout, and no explicit desktop choice is stored
- **THEN** the preview's top stays at the viewport's top, beside the sidebar's rail, and a small non-blocking bar asks `Narrow window: switch to touch layout?` with Switch and Not now
- **AND** the page leaves room for the bar, so the preview ends above it rather than behind it
- **AND** Switch renders touch mode; Not now, or a stored desktop choice, leaves the layout alone for the page
- **AND** Switch stores no layout choice: touch mode lasts while the window stays at phone width, widening it returns to desktop mode, and a reload renders the device's own mode; only the mode toggle stores a choice

### Requirement: A short touch screen's tab bar is slim
On a touch screen 500px tall or less (a phone in landscape) the bottom tab bar SHALL be about 40px tall, with each tab's label beside its icon at 600px of width or more and icons alone below that; each tab's tap box SHALL still be at least 44px tall, and its label SHALL stay its accessible name.

#### Scenario: A phone in landscape
- **WHEN** an 844×390 touch phone shows any surface
- **THEN** the tab bar is 40px tall with a label beside each icon, a tap up to 4px above it still reaches the tab, and each tab is still named Files, Preview, Chat or Terminal
