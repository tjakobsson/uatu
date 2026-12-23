# touch-navigation Specification

## Purpose
Provide a persistent per-device touch layout with full-screen Files, Preview, Chat, and Terminal tabs, live desktop-mode switching, and intent-driven surface navigation without disrupting background state.

Throughout this spec, "touch mode" and "desktop mode" are the two values of the
per-device UI mode; "wide viewport" means at or above the 900-pixel breakpoint that
also governs the desktop layout's stacking.

## Requirements

### Requirement: UI mode defaults by pointer type and persists per device
The client SHALL resolve a UI mode — `touch` or `desktop` — at boot and stamp it on the document root: a per-device stored override wins when present; otherwise coarse-pointer devices (iPhone AND iPad) default to `touch` and fine-pointer devices to `desktop`.

#### Scenario: Live mode switching changes layout without removing coarse-pointer input
- **WHEN** a client renders or switches UI mode
- **THEN** layout SHALL be keyed on the mode, while pointer-coarseness-gated affordances (touch keybar, size steppers, scroll-gesture routing) SHALL remain available in both modes on coarse-pointer devices
- **AND** switching modes SHALL take effect live without a page reload and SHALL persist per device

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

### Requirement: A preview-bound navigation brings Preview into view
When the user explicitly navigates to preview content by selecting a filename in the tree or Recent, selecting a search result, or opening a commit or other preview destination, the UI SHALL make sure Preview is visible. If Preview is not visible, the UI SHALL switch to the Preview tab. If Preview is already visible beside the active surface, the UI SHALL show the content there and MUST NOT change the active tab. Programmatic tree/Recent updates and Follow events MUST NOT switch tabs.

#### Scenario: Files controls do not switch tabs
- **WHEN** the user expands a directory, uses a Files view, query or filter control, or activates a media audition action
- **THEN** the active tab does not change

#### Scenario: Play keeps the current preview destination
- **WHEN** the user activates a media Play action
- **THEN** the UI stays in Files and retains the current preview destination

#### Scenario: Pick lands on Preview
- **WHEN** the user taps a filename in All, Recent, or Changed while Preview is not visible
- **THEN** Preview becomes active and shows that file without initiating media playback or interrupting an already active session

#### Scenario: A pick in a split keeps Files in place
- **WHEN** Files is active with Preview beside it and the user taps a filename
- **THEN** the Preview pane shows that file
- **AND** Files stays the active tab with its scroll position and expansion unchanged

#### Scenario: A search result lands on Preview
- **WHEN** the user taps a project-search result in Files while Preview is not visible
- **THEN** Preview becomes active with the matched document

#### Scenario: File events do not steal the Files tab
- **WHEN** Files is active and a file event updates the tree or Recent
- **THEN** Files remains active without automatic playback

#### Scenario: Audition stays in Files
- **WHEN** the user activates a Recent media row's Play action
- **THEN** Files remains active and the current preview and URL remain unchanged

### Requirement: A surface-directed shortcut SHALL bring its surface forward
A keyboard shortcut that acts on a specific surface SHALL make that surface visible before it acts, so its affordance is never mounted or focused inside a hidden subtree. If the surface is not visible it SHALL become the active tab. If it is already visible in a split, the shortcut SHALL act on it there and MUST NOT change the active tab.

#### Scenario: User shortcuts promote their target but background activity does not
- **WHEN** a surface-directed shortcut is pressed
- **THEN** `⌘F` SHALL target the preview and make Preview visible, and `⇧⌘F` SHALL target the Search pane in the sidebar stack and make Files visible

#### Scenario: The terminal's new-pane shortcut while Terminal is out of sight
- **WHEN** the terminal's new-pane shortcut is pressed in touch mode while another tab is in front, or while Terminal is hidden under Preview in a stacked split with the keyboard up for Preview's find
- **THEN** Terminal becomes the active tab if it was not, shows on screen, and the new terminal or the session sheet opens there

#### Scenario: The terminal's new-pane shortcut before Terminal was opened
- **WHEN** the terminal's new-pane shortcut is pressed in touch mode in a session where the Terminal tab has not been opened
- **THEN** Terminal becomes the active tab and opens with one terminal, not two

#### Scenario: The terminal's new-pane shortcut with terminals saved behind a closed panel
- **WHEN** the terminal's new-pane shortcut is pressed in touch mode while the panel is closed and holds terminals saved from an earlier show
- **THEN** Terminal becomes the active tab, the saved terminals come back, and a new terminal or the session sheet opens beside them

#### Scenario: Background activity never promotes a surface
- **WHEN** programmatic activity occurs, including follow-mode Rules C/D or file events, whether or not a user shortcut also occurs
- **THEN** it MUST NOT promote a surface; a shortcut the user presses is an act of intent, like explicit preview-bound navigation, so it may promote its surface

#### Scenario: Consumed shortcuts leave a visible usable affordance
- **WHEN** a shortcut consumes the key and suppresses the host's own handling
- **THEN** it MUST NOT leave the user with nothing visible to use

#### Scenario: Find brings the Preview tab forward
- **WHEN** the Files tab is active, Preview is not visible, and the user presses `⌘F` on a hardware keyboard
- **THEN** the Preview tab becomes active and the find bar opens on it with its input focused

#### Scenario: Find acts on a visible Preview pane
- **WHEN** Files is active with Preview beside it and the user presses `⌘F` on a hardware keyboard
- **THEN** the find bar opens on the Preview pane with its input focused
- **AND** Files stays the active tab

#### Scenario: Find follows the pane the user works in
- **WHEN** Chat is active with Preview beside it, the user taps in the Preview pane and presses `⌘F`
- **THEN** the find bar opens on the Preview pane and Chat stays the active tab
- **AND** after an interaction in Chat instead, `⌘F` opens Chat's find as it does when Chat is alone

#### Scenario: Find after work in the outline
- **WHEN** Chat is active with Preview beside it, the user taps in Chat, then in the outline's filter field, and presses `⌘F`
- **THEN** the find bar opens on the Preview pane and Chat stays the active tab

#### Scenario: Find with Preview hidden under the keyboard
- **WHEN** project search has focus in a stacked split, the keyboard has left room for Files only, and the user presses `⌘F`
- **THEN** Preview takes the visible area with the find bar's input focused, and Files stays the active tab
- **AND** when the keyboard dismisses, both panes show again

#### Scenario: Project search with Files hidden under Preview's find
- **WHEN** Preview's find field has focus in a stacked split, the keyboard has left room for Preview only, and the user presses `⇧⌘F`
- **THEN** Files takes the visible area with the search field focused, whether Files or another tab was active

#### Scenario: A tab asked for while Preview's find has the screen
- **WHEN** Preview's find field has focus in that state and a shortcut changes the active tab to Files, Chat or Terminal
- **THEN** that surface takes the visible area

#### Scenario: Project search brings the Files tab forward
- **WHEN** the Preview or Terminal tab is active and the user presses `⇧⌘F` on a hardware keyboard
- **THEN** the Files tab becomes active with the Search pane visible and its query input focused

#### Scenario: The shortcut is not consumed without an effect
- **WHEN** a surface-directed shortcut suppresses the host's native handling of that key
- **THEN** the corresponding surface is visible and the affordance it opened is usable

#### Scenario: Programmatic activity still does not promote a surface
- **WHEN** a watched-file event or a follow-mode Rule C/D update changes the tree while the Files tab is active
- **THEN** the Files tab remains active and no surface is promoted

### Requirement: The Terminal tab preserves PTY attachment across switches
Selecting the `Terminal` tab SHALL show the terminal full-screen, spawning or reattaching exactly as the desktop toggle does. Switching to another tab SHALL keep every PTY attached (output keeps accumulating, as minimize does today) and MUST NOT tear down or detach panes; returning to the Terminal tab SHALL show the same session with accumulated output. The minimized header strip SHALL NOT render in touch mode — the tab is the return affordance.

#### Scenario: Long-running process survives tab switches
- **WHEN** a process is producing output in the Terminal tab and the user switches to Preview and back
- **THEN** the same PTY is attached and the accumulated output is visible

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

### Requirement: The active tab persists per device
The active tab SHALL default to `Preview` on first use and SHALL persist per device, restoring on reload. Restoring the Terminal tab at boot SHALL follow the terminal's existing restore semantics (no PTY auto-spawn beyond what the persisted terminal state already implies, and no focus steal).

#### Scenario: Reload lands on the last tab
- **WHEN** the user was on the Files tab and reloads
- **THEN** the app boots into touch mode with the Files tab active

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

### Requirement: Desktop mode respects device safe areas
Desktop mode on a tablet SHALL retain the desktop arrangement while keeping sidebar controls, preview headings and actions, conversation controls, and the mode toggle inside the device's usable safe area. System status-bar treatments and application blur layers SHALL NOT obscure those controls.

#### Scenario: Desktop safe-area geometry tracks device changes and attached input
- **WHEN** desktop layout is evaluated after initial load, rotation, resizing, or live UI mode changes
- **THEN** the layout SHALL account for top, side, and bottom insets
- **AND** physical-device insets SHALL NOT be inferred solely from viewport width or primary pointer type, since attaching a keyboard or trackpad does not remove the device's safe areas

#### Scenario: Installed iPad app enters desktop mode
- **WHEN** an 11-inch iPad Pro opens the installed Uatu PWA in landscape and switches to desktop mode
- **THEN** the sidebar identity and controls, preview heading/actions, and chat header remain legible and operable below the system status area
- **AND** no top-edge blur covers those controls

#### Scenario: Rotation preserves the way back
- **WHEN** the iPad rotates between landscape and portrait in desktop mode with the sidebar expanded or collapsed
- **THEN** controls remain inside the updated safe area and a mode toggle remains reachable

#### Scenario: A desktop browser has no device insets
- **WHEN** desktop mode runs in a browser reporting zero safe-area insets
- **THEN** the layout does not add an artificial tablet status-bar gap

### Requirement: Desktop mode follows the visible viewport during text entry
When a tablet uses desktop mode, the workspace SHALL fit the visible viewport during software-keyboard and hardware-keyboard accessory-bar transitions, including viewport panning.

#### Scenario: Composer focus keeps desktop headers and editing controls visible
- **WHEN** the chat composer is focused on a tablet in desktop mode, whether or not a keyboard transition is occurring
- **THEN** sidebar, preview, and chat headers SHALL remain visible while the composer and send control stay above the occluded area

#### Scenario: Tablet desktop content and small occlusions retain their own boundaries
- **WHEN** a tablet uses desktop mode, with or without composer focus
- **THEN** small accessory-bar occlusions SHALL be handled even below the software-keyboard detection threshold
- **AND** Chat and preview content SHALL scroll within their appropriate panes rather than requiring whole-workspace scrolling to recover headers

#### Scenario: Editing geometry recovers without changing content state
- **WHEN** blur, keyboard dismissal, rotation, or mode switching changes geometry
- **THEN** geometry SHALL recover without clearing drafts, changing the selected conversation/document, or repeatedly forcing page scroll

#### Scenario: Magic Keyboard accessory bar appears
- **WHEN** a user with a Magic Keyboard attached to an 11-inch iPad Pro in installed-PWA desktop mode focuses the chat composer and iPadOS shows its input accessory bar
- **THEN** the workspace adjusts to the visible area
- **AND** the sidebar, preview, and conversation headers stay visible
- **AND** the composer and send button remain usable above the accessory bar

#### Scenario: Software keyboard pans the viewport
- **WHEN** the user focuses the composer with the software keyboard and the platform changes both visible viewport height and offset
- **THEN** desktop-mode geometry follows both measurements and keeps the headers and composer within the usable area

#### Scenario: Dismissal restores the workspace
- **WHEN** the keyboard or accessory bar dismisses after the user has typed a draft
- **THEN** the workspace returns to the available height without a blank keyboard-sized strip or stranded scroll offset
- **AND** the draft, selected conversation, and selected document are preserved

#### Scenario: Mode switches during editing
- **WHEN** the user switches between touch and desktop mode during an editing session
- **THEN** the target layout uses the current viewport and safe areas without stale padding or double-counted insets
- **AND** the draft and current conversation survive the switch

### Requirement: A persistent player fits above the existing touch tabs
During audition the compact player SHALL remain operable above the existing Files/Preview/Chat/Terminal tab bar. Its layout SHALL account for device safe areas, rotation, keyboard/viewport changes, and the available height of each surface. It MUST NOT obscure the last reachable file row, Chat composer, or terminal controls. Video SHALL have an expandable presentation. Switching surfaces or UI mode SHALL retain the player session and time without adding a fifth tab or a duplicate player.

#### Scenario: A clip plays while Chat is used
- **WHEN** the user switches from Files to Chat during playback on a phone
- **THEN** the compact controls remain reachable and do not cover the composer
- **AND** the same playback session continues

#### Scenario: The last Recent row is reached
- **WHEN** the player and bottom tabs are visible and the user scrolls to the end of Recent
- **THEN** the last file row and its actions can be fully brought above the player

#### Scenario: A device rotates or changes UI mode
- **WHEN** the device rotates or switches between touch and desktop presentation during playback
- **THEN** controls fit the usable viewport and the active clip retains its time without duplicate playback

#### Scenario: Terminal remains operable
- **WHEN** Terminal is shown with an active compact player
- **THEN** terminal sizing accounts for both the player and existing tabs while retaining the PTY attachment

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

### Requirement: Touch surfaces stay inside the usable area
In touch mode, every control and every line of content the user must read or operate SHALL stay inside the usable area: the layout viewport minus the device's safe-area insets on all four edges. This applies to the four surfaces and to everything that opens over them: sheets, dialogs, popovers, menus, viewers, notices and the find bar. Backgrounds MAY extend under system UI. The requirement SHALL hold for any combination of insets, including a single wide inset on one side.

#### Scenario: The configuration sheet clears a side status column
- **WHEN** the installed app runs on a 466 by 678 viewport with an 84 px right inset and a 34 px bottom inset, and the user opens the chat configuration sheet
- **THEN** the sheet's title, Done button, search field, model rows and footer controls all sit left of the inset
- **AND** every one of them can be tapped

#### Scenario: The configuration sheet clears the status column on the unfolded display
- **WHEN** the installed app runs on a 951 by 669 viewport with an 84 px right inset and the user opens the chat configuration sheet
- **THEN** the Done button and the search field sit left of the inset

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
- **THEN** the sheet starts at the bottom of the top inset and its Done button is not under the status cluster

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
- **AND** the layout chooser under the header is not covered and a tap reaches it

### Requirement: The installed app covers the whole screen
A page added to the Home Screen SHALL declare a status bar style that lets the web view cover the screen in every orientation, on the workspace page and on the Hub's pages. The page SHALL keep its content clear of the status area through the insets the device then reports. A rotation or a fold SHALL NOT leave an empty band beside the content.

#### Scenario: Portrait
- **WHEN** the installed app runs in portrait on a device that draws its status area along the top
- **THEN** the page covers the screen and its content starts below the top inset, or beside the status area where the next two requirements say so

#### Scenario: Rotation
- **WHEN** the device rotates from portrait to landscape and back
- **THEN** each orientation has the layout it has when the app is launched in it

#### Scenario: An app installed earlier
- **WHEN** the app was added to the Home Screen before this change
- **THEN** it keeps the earlier status bar until it is removed and added again

### Requirement: The installed app is laid out for the whole height of the screen
In an installed app the workspace page's root SHALL be at least as tall as the large viewport, so that the surfaces and the tab bar reach the bottom of the screen even where the platform reports a window shorter than the screen it covers. In a browser tab the root SHALL keep the height of the visible page, so the page does not scroll.

#### Scenario: The window is reported shorter than the screen
- **WHEN** the installed app covers a 669 px tall screen and the platform reports a window 648 px tall
- **THEN** the tab bar ends at the bottom of the screen, above the bottom inset
- **AND** a tap on a tab there selects it

#### Scenario: A browser tab
- **WHEN** the same page is open in a browser tab
- **THEN** the root is no taller than the visible page

### Requirement: Content stays clear of a rounded corner that no inset covers
In an installed app on a device that reports a safe-area inset, on a display at least 600 points on its short side, where a top corner of the screen has a top inset under 18 points and a side inset under 16 points, the usable area SHALL start 18 points below the top edge. Surfaces and everything that opens over them SHALL keep their controls and text below it. Backgrounds MAY run to the edge. Where the condition does not hold, the top of the usable area SHALL be the top inset alone.

#### Scenario: Unfolded iPhone Duo in landscape, installed app
- **WHEN** the installed app runs on a 951 by 669 point display with an 84 point right inset, a 34 point bottom inset and no top or left inset
- **THEN** each surface's first control and first line of text sit at least 18 points below the top edge
- **AND** each surface's background reaches the top edge

#### Scenario: The same display in a browser tab
- **WHEN** a browser tab shows the app on that display
- **THEN** the surfaces start at the top of the page

#### Scenario: Folded iPhone Duo
- **WHEN** the installed app runs on the 466 by 678 point cover display
- **THEN** the surfaces start at the top of the screen

#### Scenario: A phone in landscape
- **WHEN** the installed app runs with a 59 point inset on both sides and no top inset
- **THEN** the surfaces start at the top of the screen

### Requirement: The surfaces use the band beside a status cluster
Where the top inset is 72 points or more on a display at least 600 points wide, the four surfaces SHALL start 18 points below the top edge, not below the inset, and each surface's header SHALL keep the top right 150 points of the band free for the system's status cluster. In a split this applies to the pane under the cluster: the top pane stacked, the right pane side by side. Sheets, dialogs, menus, viewers, notices and the switcher SHALL stay below the whole inset.

#### Scenario: Every header and the find bar
- **WHEN** the same display shows the header of Files, Chat, a transcript opened from Chat, Terminal or Preview, or the find bar
- **THEN** that header or bar keeps the top right 150 by 82 points free

#### Scenario: Unfolded iPhone Duo in portrait, installed app
- **WHEN** the installed app runs on a 669 by 951 point display with an 82 point top inset and shows Files, Chat, Terminal or Preview
- **THEN** the surface's header starts 18 points below the top edge
- **AND** no control or text of the surface sits in the top right 150 by 82 points

#### Scenario: A stacked split
- **WHEN** the same display shows Preview above the active surface
- **THEN** Preview's header starts 18 points below the top edge and keeps the same box free
- **AND** the surface below is unchanged

#### Scenario: A side-by-side split
- **WHEN** a display with such a top inset shows Chat at 320 px beside Preview
- **THEN** Preview's header keeps the box free, and Chat's header keeps none of its width for it, so its conversation picker has the room

#### Scenario: Overlays keep the inset
- **WHEN** the configuration sheet, the switcher or the outline opens on the same display
- **THEN** its controls and text sit below the 82 point inset

#### Scenario: A phone in portrait
- **WHEN** the installed app runs on a 390 point wide screen with a 47 point top inset
- **THEN** every surface starts below the inset

### Requirement: The tab bar moves into a wide side inset
When touch mode runs with a left or right safe-area inset at least 72 points wide on the screen, the tab bar SHALL render as a vertical rail inside that inset, the wider one where both sides have one, and surfaces SHALL extend down to the bottom safe edge. The rail SHALL be anchored to the bottom safe edge and be no taller than its controls need, so the top of the inset stays free for system status. With no side inset that wide, the bar SHALL stay along the bottom.

#### Scenario: Folded iPhone Duo, installed app
- **WHEN** the installed app runs in touch mode on the 466 by 678 point cover display with an 84 point right inset and a 34 point bottom inset
- **THEN** the four tabs and the switcher button are stacked vertically inside the right inset, ending above the bottom inset
- **AND** none of them sits in the top 300 points of the inset
- **AND** the active surface is 382 points wide and extends to the bottom safe edge

#### Scenario: Unfolded iPhone Duo in landscape, installed app
- **WHEN** the installed app runs in touch mode on the 951 by 669 point inner display with an 84 point right inset and a 34 point bottom inset
- **THEN** the four tabs, the split control and the switcher button are stacked vertically inside the right inset, ending above the bottom inset
- **AND** none of them sits in the top 250 points of the inset
- **AND** no strip along the bottom is taken from the surfaces

#### Scenario: Unfolded iPhone Duo in portrait, installed app
- **WHEN** the installed app runs in touch mode on the 669 by 951 point inner display with no side inset
- **THEN** the tab bar renders along the bottom

#### Scenario: Folded iPhone Duo, Safari tab
- **WHEN** Safari shows the app on the outer display with a 382 px viewport and zero insets
- **THEN** the tab bar renders along the bottom

#### Scenario: A phone in landscape keeps the bottom bar
- **WHEN** touch mode runs with side insets narrower than 72 points
- **THEN** the tab bar renders along the bottom

#### Scenario: The inset is judged in points
- **WHEN** a page that rests at scale 0.75 reports side insets of 59 points, which are 79 CSS px
- **THEN** the tab bar renders along the bottom

#### Scenario: The player sits beside the rail
- **WHEN** a clip plays while the tab bar is a rail
- **THEN** the compact player spans the surface's width at the bottom safe edge and does not extend under the rail

### Requirement: The rail keeps the tab bar's controls
As a rail, each tab SHALL keep a touch target of at least 44 by 44 CSS px, its label, its selected state and its badges. The switcher button and the split control SHALL sit in the rail below the tabs, in the order the bottom bar gives them. On a screen 500 CSS px tall or less the rail's cells SHALL shrink to their 44 px minimum.

#### Scenario: The rail keeps the tab contract
- **WHEN** the tab bar renders as a rail
- **THEN** it has `role="tablist"` with a vertical orientation, one selected tab, and the same arrow-key, Home and End navigation
- **AND** the Terminal unseen-output dot and the Chat attention mark still show
- **AND** the switcher button stays outside the tablist and the arrow keys skip it

#### Scenario: A short screen
- **WHEN** the rail renders on a screen 500 CSS px tall or less
- **THEN** each of its cells is 44 px tall
- **AND** each tab shows its label under its icon, inside its cell
- **AND** every tab and the switcher button sit above the bottom inset

### Requirement: An open keyboard is recognised however the platform reports it
On a touch-screen device, Chat and Terminal SHALL treat the software keyboard as open whenever a text control has focus and the visible height is more than 80 CSS px below the height the same viewport has with no keyboard, whether the platform shrinks only the visual viewport or the layout viewport too, and at any page zoom. While the keyboard is open the composer SHALL NOT keep padding for the home indicator or leave a blank band above the keyboard beyond what the platform's bar needs.

#### Scenario: The platform shrinks the layout viewport
- **WHEN** the chat composer has focus on a 669 by 951 viewport and both the layout height and the visible height drop to 516
- **THEN** Chat is in its keyboard-open state
- **AND** the composer has no blank strip under its controls

#### Scenario: The platform shrinks only the visual viewport
- **WHEN** the chat composer has focus on a 390 by 844 viewport and only the visible height drops
- **THEN** Chat is in its keyboard-open state, as it is today

#### Scenario: Rotation with the keyboard open
- **WHEN** the device rotates or folds while the keyboard is open
- **THEN** the keyboard-open state is judged against the new viewport, not the old one

#### Scenario: Rotation where the keyboard shortened the window
- **WHEN** the chat composer has focus in a 390 by 844 installed app whose keyboard shortened the window, and the phone turns to 844 by 390 with the field still focused, the window at its whole height and 180 px visible above the keyboard
- **THEN** Chat is in its keyboard-open state
- **AND** the composer and its send control end above the keyboard

#### Scenario: The keyboard carried through a rotation goes
- **WHEN** that field then loses focus and its keyboard goes, the visual viewport still reports 180 px, and a script focuses the field 350 ms later
- **THEN** Chat is not in its keyboard-open state
- **AND** turning the phone again with that field focused and 180 px still reported does not put it in that state
- **AND** focus moved straight from one text field to another with the keyboard up keeps it in that state

#### Scenario: A hardware keyboard
- **WHEN** a text control has focus and the visible height does not drop
- **THEN** Chat is not in its keyboard-open state

#### Scenario: A computer's window made shorter
- **WHEN** the chat composer has focus on a computer with no touch screen and its window is made 200 px shorter
- **THEN** Chat is not in its keyboard-open state
- **AND** its task, subagent and wakeup lists stay showing

### Requirement: Focusing a text control never zooms the page
On any device with a touch screen, in touch mode and in desktop mode, focusing a text control SHALL NOT change the page's zoom. This covers every text input, search field, text area, dropdown and editable region: in the workspace page, in everything that opens over it, in the terminal, and on the Hub's pages. A control that no rule names SHALL be covered too. Zoom the user sets by pinching SHALL stay available.

#### Scenario: Every text control in the workspace page
- **WHEN** a touch-mode user focuses, one after another, the chat composer, the find bar, project search, the files filter, the conversation rename field, the outline filter, the model search, the terminal login field, a free-form answer field, the workspace switcher's search, a worktree dialog field, and each dropdown
- **THEN** the page's zoom is the same after each focus as before it
- **AND** each control's text is at least 16 points on the screen, the size below which iOS zooms: 16 CSS px on a page that rests at scale 1

#### Scenario: A device whose pages rest below scale 1
- **WHEN** the page rests at scale 0.75 with the whole layout viewport visible, as on an iPhone Duo, and the user focuses any of the same controls
- **THEN** the page's zoom is the same after each focus as before it
- **AND** each control's text is at least 21.33 CSS px, which is 16 points on that screen

#### Scenario: A resting scale between thousandths
- **WHEN** the page rests at scale 0.7496
- **THEN** each control's text is at least 21.35 CSS px, which is 16 points on that screen
- **AND** not the 21.34 px a scale rounded to 0.75 gives, which is under 16 points and zooms

#### Scenario: Typing in the terminal
- **WHEN** the user taps the terminal and the keyboard opens
- **THEN** the page's zoom is unchanged

#### Scenario: Desktop mode on a tablet
- **WHEN** an iPad in desktop mode focuses any of the same controls
- **THEN** the page's zoom is unchanged

#### Scenario: The Hub's pages
- **WHEN** a phone user focuses a field on the Hub's login, dashboard, Add workspace or Settings page
- **THEN** the page's zoom is unchanged

#### Scenario: A control added later
- **WHEN** a text control is rendered that no style rule names
- **THEN** its text is still at least 16 points on the screen on a device with a touch screen

#### Scenario: A computer with no touch screen
- **WHEN** a desktop browser with no touch screen renders the app
- **THEN** every text control keeps the text size it has today

#### Scenario: Pinching still works
- **WHEN** the user pinches the page
- **THEN** the page zooms as the platform allows

### Requirement: The layout stays correct while the page is zoomed
When the page is zoomed, by a pinch or by the platform, every surface SHALL keep measuring the screen and the keyboard as it does unzoomed. Zoom alone SHALL NOT be read as a keyboard, and SHALL NOT stop a surface from reacting to one. Every surface and overlay SHALL work from the same measurement, so no two of them disagree about the screen's size. Panning a zoomed page SHALL NOT resize the layout. This applies in touch mode and in desktop mode.

#### Scenario: A page that rests below scale 1 is not zoomed
- **WHEN** the page reports a scale of 0.75 with the whole layout viewport visible and no keyboard open
- **THEN** no surface enters its keyboard-open state
- **AND** Chat, Terminal and the tab bar have the sizes they have on the same viewport resting at scale 1

#### Scenario: The zoom iOS makes on such a page
- **WHEN** that page is zoomed from 0.75 to scale 1 as a field takes focus, and the keyboard takes the bottom 495 px of a 621 by 794 viewport
- **THEN** Chat is in its keyboard-open state
- **AND** the composer ends at the top of the keyboard, where it ends with the same keyboard and no zoom

#### Scenario: The keyboard opens while zoomed
- **WHEN** the page is zoomed to 1.14 on a 466 by 678 viewport, the user focuses the chat composer, and the keyboard takes the bottom 330 px of the screen
- **THEN** Chat is in its keyboard-open state
- **AND** the composer ends at the top of the keyboard, not under it

#### Scenario: The keyboard closes while zoomed
- **WHEN** the keyboard is open in Chat, the page becomes zoomed, and the keyboard then dismisses
- **THEN** Chat returns to its full height with no blank band under the composer
- **AND** the tab bar is visible and its tabs work

#### Scenario: Zoom with no keyboard
- **WHEN** the user pinches to 1.5 with no text control focused
- **THEN** no surface enters its keyboard-open state
- **AND** Chat, Terminal and the tab bar keep the sizes they have unzoomed

#### Scenario: The terminal and the tab bar agree
- **WHEN** the page is zoomed with Terminal active and no keyboard open
- **THEN** the terminal ends at the tab bar's top edge
- **AND** its row and column counts are the same as unzoomed

#### Scenario: A sheet opened while zoomed
- **WHEN** the user opens the chat configuration sheet or the workspace switcher while the page is zoomed
- **THEN** it has the size and position it has unzoomed

#### Scenario: Answering a question while zoomed
- **WHEN** the page is zoomed to 2, the keyboard is open, and the user focuses the field of a question in Chat
- **THEN** the field and its answer buttons are scrolled into the part of the page that shows, above the keyboard

#### Scenario: Panning
- **WHEN** the user pans a zoomed page
- **THEN** no surface changes size and the transcript's scroll position is not corrected

#### Scenario: Back to normal zoom
- **WHEN** the user returns the page to normal zoom
- **THEN** the layout is the one a fresh load of the same viewport would show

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
- **AND** its twelve dots close up to fit, each still under the one before and each taking a tap
- **AND** with the keyboard closed the rail is centred on the surface as before

### Requirement: Display changes preserve working state
When the viewport changes because the device folds, unfolds, rotates, or moves between displays or windows, touch mode SHALL re-lay out for the new viewport without losing working state. The chat draft, the selected conversation, the selected document, each surface's scroll position, the terminal session and its output, and media playback SHALL survive. Geometry SHALL follow the new viewport and insets with no stale keyboard offset, inset padding, or tab bar placement.

#### Scenario: Unfolding mid-conversation
- **WHEN** the user is typing a chat draft on the outer display and unfolds the device
- **THEN** the same conversation and draft are shown on the inner display
- **AND** the tab bar and surfaces use the inner display's insets

#### Scenario: Folding with a split showing
- **WHEN** Terminal is active with Preview beside it on the inner display and the user folds the device
- **THEN** the outer display shows Terminal alone with the same session and output
- **AND** unfolding again shows Preview beside it at the scroll position it had

#### Scenario: Folding with the keyboard open
- **WHEN** the software keyboard is open and the device folds or unfolds
- **THEN** the focused surface fits the new visible area once the platform settles
- **AND** no blank keyboard-sized strip remains after the keyboard dismisses

#### Scenario: The platform reloads the page on a display change
- **WHEN** the platform reloads the app during a fold or unfold
- **THEN** the app restores the active tab, split choice, selected document and conversation from stored state

#### Scenario: Leaving the split with Source and Rendered both open
- **WHEN** the reader has scrolled the Rendered pane beside Source in a split and taps the Preview tab
- **THEN** Preview alone shows both panes with the document in them
- **AND** the Rendered pane is at the section the reader was on
- **AND** that holds when the Source pane, read to the end of its wrapped lines, falls back as the lines unwrap in the wider pane

### Requirement: Scrolling a document moves nothing that is fixed
In touch mode, scrolling Preview or the terminal's transcript SHALL leave the tab bar, Preview's header and every other fixed control where they are, on the display the app opened on and after any fold, unfold or rotation. In an installed app the window SHALL NOT scroll for either: the document scrolls inside the page. In a browser tab the window SHALL scroll the document as it did.

#### Scenario: After a fold
- **WHEN** the installed app has been folded or unfolded and the user scrolls a document in Preview with a finger
- **THEN** the tab bar stays at its edge and Preview's header stays at the top
- **AND** the window's scroll position is 0

#### Scenario: The terminal's transcript
- **WHEN** the user opens the terminal's transcript in the installed app, which opens at its end, and scrolls to its start
- **THEN** Done stays at the bottom
- **AND** the window's scroll position is 0

#### Scenario: A drag past zoomed media's edge
- **WHEN** the user drags zoomed media in Preview past its top or bottom edge in the installed app
- **THEN** the rest of the drag scrolls the document
- **AND** the window's scroll position is 0

#### Scenario: A browser tab
- **WHEN** the same document is scrolled in a browser tab on a phone
- **THEN** the window scrolls it, as before this change

### Requirement: Layout follows reported geometry, not device identity
Touch-mode layout decisions SHALL be made from the viewport size, the safe-area insets, and posture or viewport-segment information when the platform offers it. They MUST NOT depend on the user agent string or a device model. Every behaviour in this spec SHALL work when the platform offers no posture or segment information.

#### Scenario: Posture information is absent
- **WHEN** the app runs where the Device Posture and Viewport Segments APIs do not exist
- **THEN** the side rail, the split, and state preservation all work from viewport size and insets alone

#### Scenario: Another device reports the same geometry
- **WHEN** a different device reports the same viewport size and insets as a folded iPhone Duo
- **THEN** it gets the same layout
