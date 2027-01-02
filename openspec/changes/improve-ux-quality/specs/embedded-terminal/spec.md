## MODIFIED Requirements

### Requirement: Phone-class viewports auto-promote the terminal to fullscreen
In touch mode the panel SHALL render fullscreen whenever the Terminal tab is active — regardless of the stored display mode, and without overwriting the stored display-mode preference, mirroring the right-dock narrow-viewport fallback. Leaving the fullscreen terminal with `Esc` SHALL switch to the Preview tab; switching tabs SHALL keep every PTY attached. Neither the `normal` docked strip nor the minimized header strip SHALL ever render in touch mode.

#### Scenario: Opening the Terminal tab lands in fullscreen
- **WHEN** a user in touch mode activates the Terminal tab while the stored display mode is `normal`
- **THEN** the panel renders fullscreen
- **AND** the stored display-mode preference is unchanged

#### Scenario: Desktop mode restores the stored display mode
- **WHEN** the terminal was fullscreen via the Terminal tab in touch mode
- **AND** the device switches to desktop mode (or the session is opened on a desktop)
- **THEN** the panel renders in the stored display mode and dock

#### Scenario: Leaving fullscreen switches to Preview
- **WHEN** the panel is fullscreen in touch mode and the user presses `Esc`
- **THEN** the Preview tab becomes active
- **AND** every PTY remains attached

### Requirement: Panel supports minimize and fullscreen display modes

The desktop panel header SHALL provide minimize, fullscreen, and End controls. Minimize SHALL collapse to a header bar while keeping every PTY attached. Desktop fullscreen SHALL fill main content, retaining sidebar and topbar; touch fullscreen SHALL fill the visual viewport with the bottom tab bar as navigation chrome. Both changes SHALL be reversible without PTY-state loss, and active display mode SHALL persist across reloads.

#### Scenario: Touch fullscreen follows collapsing browser chrome
- **WHEN** touch fullscreen is active, including while the browser URL bar collapses or expands
- **THEN** dynamic-viewport units keep the panel pinned to the entire visual viewport without a gap
- **AND** no sidebar or preview is visible, the page behind cannot scroll, and the bottom tab bar remains navigation chrome

#### Scenario: Minimize collapses without losing the session
- **WHEN** a pane is running an active process (e.g., `tail -f` is producing output)
- **AND** the user clicks minimize
- **THEN** the panel body is hidden and only the header bar remains visible
- **AND** every PTY remains attached
- **AND** restoring the panel resumes display of accumulated output

#### Scenario: Fullscreen expands within the app grid
- **WHEN** the user clicks fullscreen in desktop mode
- **THEN** the panel expands to cover the main content area
- **AND** the sidebar and the topbar remain visible
- **AND** xterm fit recalculates so panes use the new dimensions

#### Scenario: Fullscreen covers the whole screen in touch mode
- **WHEN** the panel enters fullscreen in touch mode
- **THEN** the panel covers the visual viewport above the tab bar with no sidebar or preview visible
- **AND** the page behind the panel cannot scroll
- **AND** xterm fit recalculates so panes use the new dimensions

#### Scenario: Esc exits fullscreen
- **WHEN** the panel is in fullscreen mode
- **AND** the user presses `Esc` (and no confirmation modal is open)
- **THEN** in desktop mode the panel returns to its previous display mode, and in touch mode the Preview tab becomes active
- **AND** PTYs remain attached

#### Scenario: Display mode persists across reload
- **WHEN** the user puts the panel in fullscreen mode and reloads the page
- **THEN** on reload the panel is restored to fullscreen mode

#### Scenario: The toggle restores a minimized panel
- **WHEN** the panel is minimized in desktop mode and the user presses Ctrl+` or activates a Terminal toggle
- **THEN** the panel returns to its normal size, or fills the work area when the window has no room for both, with focus in the active pane, instead of being hidden

#### Scenario: The toggles of a minimized panel
- **WHEN** the panel is minimized in desktop mode
- **THEN** the Terminal controls in the sidebar and on its rail read as not pressed, with a dot and a tooltip that say a terminal is running

#### Scenario: Header controls are easy to hit
- **WHEN** the panel header renders
- **THEN** each control is at least 24 by 24 CSS pixels in desktop mode and at least 44 by 44 in touch mode

### Requirement: Panel supports splitting into multiple terminal panes

The panel SHALL provide a split control creating concurrent panes within it, each with its own PTY, `sessionId`, focus, End control while there are several in desktop mode, and resizer between siblings. Panes SHALL be side-by-side when bottom-docked and stacked when right-docked. Pane count is bounded by the soft cap (8) and per-pane minimum drag size, preventing unusable widths; splitting SHALL be disabled at the cap. Closing the last pane SHALL hide the panel.

#### Scenario: Split dragging cannot collapse a pane below usable size
- **WHEN** the user drags a resizer between sibling panes
- **THEN** the per-pane minimum drag size bounds the layout so no pane collapses below usable width
- **AND** each pane retains independent focus, an End control, and a resizer between it and its sibling

#### Scenario: Split spawns a second pane with a fresh PTY
- **WHEN** a single-pane panel is open and the user activates split
- **THEN** a second pane appears
- **AND** within 500 milliseconds it is connected to a new PTY with its own `sessionId`
- **AND** keyboard focus moves to the new pane

#### Scenario: Split orientation matches dock
- **WHEN** the panel is bottom-docked and split
- **THEN** the two panes are arranged side-by-side, each occupying half the panel width by default
- **WHEN** the panel is right-docked and split
- **THEN** the two panes are stacked, each occupying half the panel height by default

#### Scenario: Inter-pane resizer adjusts split ratio
- **WHEN** the panel is split
- **AND** the user drags the resizer between the two panes
- **THEN** the panes' relative sizes change accordingly
- **AND** both xterm fit addons recompute their grids

#### Scenario: Split control disabled at the soft cap
- **WHEN** the panel already has the maximum number of panes (8)
- **THEN** the split control is disabled

#### Scenario: Closing the last pane hides the panel
- **WHEN** the panel has one pane (the user has previously closed the other or never split)
- **AND** the user ends it with the panel's `End terminal` control (after confirmation, if it has an attached PTY)
- **THEN** the panel is removed from layout
- **AND** the persisted visibility flag becomes hidden

#### Scenario: Closing one of multiple panes keeps the panel open
- **WHEN** the panel has two or more panes
- **AND** the user closes one (after confirmation, if attached)
- **THEN** that pane is removed
- **AND** the remaining panes expand to share the freed space
- **AND** the panel and the other PTYs remain visible

#### Scenario: One pane has one close control
- **WHEN** the panel shows a single pane
- **THEN** the pane has no End control of its own, since the panel's does the same

#### Scenario: Close covers no text
- **WHEN** the panel shows several panes in desktop mode and a line fills a pane's width
- **THEN** the line wraps before the pane's End control

#### Scenario: One close control in touch mode
- **WHEN** several panes are attached in touch mode, which shows one of them
- **THEN** the panel's `End all terminals` is the only End control on the surface, and the terminal switcher ends a single terminal

### Requirement: Phone-class viewports hide panel geometry controls
In touch mode the panel header SHALL hide the split, dock-toggle, minimize and fullscreen controls and the panel resizer, keeping the title, font-size and End controls: the tab bar is the way out of the terminal. Hiding SHALL be presentation-only: stored dock, size, and split state remain intact and reappear in desktop mode.

#### Scenario: Touch header is slim
- **WHEN** the terminal panel renders in touch mode
- **THEN** the split, dock-toggle, minimize and fullscreen buttons and the resizer are not visible
- **AND** the font-size and End controls remain available

#### Scenario: Geometry state survives touch mode
- **WHEN** a session whose panel is right-docked and split is viewed in touch mode and later in desktop mode
- **THEN** the desktop view renders the panel right-docked with its split panes intact

### Requirement: Terminal panel is resizable and persistent

The panel SHALL remain resizable within the limits the visible work sets, with its display modes, and responsive fallback. Dock, dimensions, display mode, visibility, split geometry, and pane arrangement SHALL be client state, namespaced by workspace/base path in browser storage or owned by the native client where applicable. These values MUST NOT become personal Hub workspace state or apply to another client. Legacy terminal persistence keys SHALL not be migrated when this model is enabled.

#### Scenario: Drag resizes only the current client
- **WHEN** a user resizes a terminal panel on one client
- **THEN** its xterm grids refit and the client stores the new local dimension
- **AND** another client's terminal geometry is unchanged

#### Scenario: Dock dimensions remain independent locally
- **WHEN** a client stores bottom height and right width values
- **THEN** switching docks restores the corresponding local dimension

#### Scenario: Narrow viewport adapts without overwriting preference
- **WHEN** a locally right-docked terminal enters a narrow viewport
- **THEN** it falls back to bottom presentation
- **AND** the local right-dock preference remains available when the viewport widens

#### Scenario: Legacy terminal keys are ignored
- **WHEN** only legacy terminal persistence and reattach-hint keys exist
- **THEN** the new terminal model starts from current defaults and inventory

#### Scenario: The terminal leaves the work its room
- **WHEN** the user drags the bottom terminal's divider, moves it by key, or restores a taller stored height, and the window has room for both
- **THEN** the terminal stops where an open Chat keeps its useful height (`opencode-chat`: 180px plus 15rem), with its whole composer and several lines of transcript, and where Preview keeps its header and about 180px of the document (180px plus 5.5rem)
- **AND** a smaller window, or a composer that grows, shrinks the terminal the same way, and the stored size stays the one the user chose

#### Scenario: No room for the terminal beside the work
- **WHEN** a desktop window is too short for the bottom terminal at its smallest and Chat's header, composer and one line of transcript together
- **THEN** one of them is shown whole: the terminal filling the work area, or the work above the terminal's header row
- **AND** the terminal's own controls and the ways into Preview and Chat change which one, and the stored display mode stays as it was, so a taller window shows both again

#### Scenario: Chat under a terminal that fills the work area
- **WHEN** Chat is open and the terminal fills the work area over it
- **THEN** the Chat controls in the sidebar and on its rail read as not pressed, and the Terminal's as pressed
- **AND** one press on a Chat control shows Chat, still open, with focus in it, and Restore, the Terminal controls or the terminal's shortcut bring the terminal back

#### Scenario: A window too short for the terminal's header row
- **WHEN** a desktop window has no room for Chat's header, its whole composer, a line of the transcript and the minimized terminal's header row
- **THEN** the transcript shrinks to that line first, then the header row leaves the window, so Send and Stop are whole and nothing covers them
- **AND** the Terminal controls in the sidebar and on its rail read as not pressed and bring the terminal back

### Requirement: Terminal entry point lives in the sidebar
The control that toggles the terminal panel's visibility SHALL be located in the sidebar's mode-control region, adjacent to (and orthogonal with) the Author/Review mode controls. The control SHALL give the toggle shortcut in its tooltip and, where there is room, as a badge. The terminal SHALL NOT be presented as a third mutually-exclusive mode alongside Author and Review.

#### Scenario: Sidebar toggle reveals the terminal
- **WHEN** the user clicks the "Terminal" control in the sidebar with the panel hidden
- **THEN** the panel becomes visible
- **AND** the Author/Review mode selection is unchanged

#### Scenario: Mode switches preserve terminal visibility
- **WHEN** the panel is visible
- **AND** the user toggles between Author and Review modes
- **THEN** the panel remains visible across the switch
- **AND** all attached PTYs remain alive

#### Scenario: No terminal entry point in the preview toolbar
- **WHEN** the UI renders with the embedded-terminal feature enabled
- **THEN** there is no terminal toggle button rendered inside the preview toolbar

#### Scenario: The shortcut is written as the platform writes it
- **WHEN** the Terminal control renders on Linux or Windows, or on macOS
- **THEN** its shortcut reads ``Ctrl+` `` or ``⌃` `` in the badge and in the tooltips of the sidebar and rail controls
- **AND** the badge hides before the control's label is cut

### Requirement: Touch devices get a terminal keybar

In touch mode and on coarse-pointer devices the terminal SHALL show a keybar with Escape, Tab, Control-C/D/Z, arrows, Page Up/Down, Home, End, Paste, sticky Ctrl, and terminal switching. Keys SHALL take the focused PTY's typed-input path. Actions MUST preserve terminal focus, except that the switcher holds it while open. It SHALL NOT appear in desktop mode with a fine pointer, SHALL clear a home-indicator inset, and SHALL disable switching with other non-selection keys during Select.

#### Scenario: The keybar's look and paging
- **WHEN** the keybar shows in either theme
- **THEN** it has the terminal's dark colours, its page keys read `pgup` and `pgdn`, and its keys are at least 36 points wide and 44 tall, or 36 tall on a screen at most 500px high
- **AND** a key that the row's edge cuts fades out before the edge
- **AND** the panel's header, frame and first key stand clear of a rounded screen corner that no inset covers
- **AND** when the keys do not fit, a paging control has a place of its own beside them, never over a key and at least 44px wide, and moves by whole keys; at the end it leads back to the first keys

#### Scenario: Sticky Ctrl exposes and consumes its single-shot latch
- **WHEN** Ctrl is tapped on the keybar
- **THEN** its armed state is visually indicated and MUST be exposed through `aria-pressed`
- **AND** the next printable character is composed to its control character before PTY delivery and releases the latch; tapping Ctrl again while armed cancels it

#### Scenario: Terminal switching has an accessible name and state
- **WHEN** the coarse-pointer keybar is shown
- **THEN** its switch action MUST name the terminal switcher accessibly and expose sheet state with `aria-expanded`
- **AND** activation toggles that sheet rather than opening another

#### Scenario: Every Paste activation retains gesture, cardinality, and paste semantics
- **WHEN** the coarse-pointer keybar provides Paste or a user activates it
- **THEN** Paste MUST remain keyboard-operable and request the clipboard from release-time or equivalent semantic button activation carrying transient user activation
- **AND** each activation MUST read the clipboard at most once and paste at most once, sending non-empty text through xterm's paste path with newline normalization and bracketed-paste handling
- **AND** unavailable Clipboard API, synchronous failure, rejected read, or empty text MUST be inert without PTY input or an uncaught error

#### Scenario: Interrupting a process from an iPad
- **WHEN** a user on a coarse-pointer device runs a foreground process and taps the keybar's Control-C
- **THEN** the byte 0x03 reaches the PTY and the process receives the interrupt
- **AND** the terminal keeps keyboard focus

#### Scenario: Paging through a TUI
- **WHEN** a user on a coarse-pointer device has a pager open and taps the keybar's Page Down
- **THEN** the sequence 0x1b `[6~` reaches the PTY
- **AND** the terminal keeps keyboard focus

#### Scenario: Switch opens the terminal switcher
- **WHEN** a user on a coarse-pointer device taps the keybar's switch action
- **THEN** the terminal switcher opens over the terminal surface
- **AND** the control reports `aria-expanded="true"`

#### Scenario: Switch toggles rather than stacking
- **WHEN** the user taps the switch action while the switcher is already open
- **THEN** the switcher closes and focus returns to the visible pane
- **AND** no second sheet is created

#### Scenario: Touch Paste waits for release-time activation
- **WHEN** a user presses the keybar's Paste with a non-mouse pointer
- **THEN** the press preserves terminal focus without requesting the clipboard
- **AND** the clipboard read starts from the release-time or equivalent semantic activation

#### Scenario: Pasting a command from the clipboard
- **WHEN** a user activates the keybar's Paste and the platform grants a non-empty clipboard read
- **THEN** the clipboard text is forwarded through xterm's paste path to the focused pane
- **AND** bracketed-paste markers are emitted when the shell has enabled bracketed-paste mode
- **AND** the terminal keeps keyboard focus

#### Scenario: A touch activation pastes exactly once
- **WHEN** one touch produces its pointer and click event sequence on the Paste control
- **THEN** the clipboard is read at most once
- **AND** the clipboard text is pasted at most once

#### Scenario: Keyboard user activates Paste
- **WHEN** a keyboard user focuses the Paste button and activates it with Enter or Space
- **THEN** the clipboard read and xterm paste follow the same behavior as touch activation

#### Scenario: Clipboard read cannot provide text
- **WHEN** the Clipboard API is unavailable, invocation throws synchronously, the read rejects, or the clipboard is empty
- **THEN** nothing is written to the PTY
- **AND** no error escapes the Paste action
- **AND** the terminal keeps keyboard focus

#### Scenario: Sticky Ctrl composes a reverse-search
- **WHEN** the user taps the keybar's Ctrl (the key shows its armed state) and then types `r` on the software keyboard
- **THEN** the byte 0x12 reaches the PTY instead of the letter r
- **AND** the latch releases so the following typed character arrives unmodified

#### Scenario: Arming Ctrl twice cancels it
- **WHEN** the user taps Ctrl and then taps Ctrl again before typing
- **THEN** the latch is released and the next typed character reaches the PTY unmodified

#### Scenario: Desktop layouts are unchanged
- **WHEN** the terminal panel renders in desktop mode on a fine-pointer device
- **THEN** no keybar row is shown

#### Scenario: Touch mode used with a mouse
- **WHEN** a fine-pointer browser runs touch mode and the user clicks a key of the keybar
- **THEN** the key's sequence reaches the PTY and the terminal keeps keyboard focus

#### Scenario: The row says that more keys follow
- **WHEN** the keys do not all fit, as on a 390px phone
- **THEN** the four arrow keys are within the first view and a control at the row's end shows that more keys follow and scrolls to them
- **AND** at the end of the row that control leads back to the first keys, and when every key fits it is not shown

### Requirement: Touch devices can adjust the terminal font size at runtime
Panel headers SHALL, in touch mode and on coarse-pointer devices, offer decrease/increase font-size controls that immediately update and refit every xterm pane without PTY reconnection. The default SHALL be 13 CSS pixels, or as many as make at least 12 points where the page rests below scale 1. A chosen size SHALL persist per device in place of the default, within fixed bounds; stepping back to the default SHALL clear it. Controls SHALL NOT appear in desktop mode with a fine pointer.

#### Scenario: Font adjustments clamp and return to the configured default
- **WHEN** a coarse-pointer user steps the font size to a bound or back to the default
- **THEN** the size stops at that bound
- **AND** reaching the default clears the per-device choice, so the default applies again

#### Scenario: Growing the font on an iPad
- **WHEN** a user on a coarse-pointer device taps the increase-font-size control
- **THEN** every pane re-renders at the larger size and refits its rows and columns
- **AND** the PTYs remain attached

#### Scenario: Adjustment survives reload and shadows config
- **WHEN** a user has stepped the font size up and reloads the page
- **THEN** the terminal renders at the adjusted size, and a `terminal` block in `.uatu.json` changes nothing

#### Scenario: A page that rests at three quarters
- **WHEN** the terminal opens on an iPhone Duo, whose page rests at 0.75, with no size chosen
- **THEN** its text is 16 CSS pixels, 12 points on the glass
- **AND** a size the user chose there or before is kept as chosen

#### Scenario: Desktop header is unchanged
- **WHEN** the terminal panel renders in desktop mode on a fine-pointer device
- **THEN** no font-size controls are shown

### Requirement: Closing the terminal pane confirms loss of session

Ending a pane with at least one attached PTY SHALL show a shell-session-loss confirmation modal, focus Cancel by default, and dismiss on `Esc`. Teardown SHALL require explicit confirmation and send the explicit terminate signal to the server before closing the WebSocket. The controls that end shells SHALL carry a bin and a name that says so, never the × that only hides. Confirmation SHALL NOT appear for keyboard panel toggle, minimize, fullscreen toggle, or closing an already-exited shell.

#### Scenario: Close button on attached pane prompts confirmation
- **WHEN** a pane has an attached PTY
- **AND** the user clicks its `End this terminal` button
- **THEN** a confirmation modal appears with text describing that the session will be lost
- **AND** focus is on the cancel action
- **WHEN** the panel shows several terminals and the user activates `End all terminals` in its header
- **THEN** the modal and its confirming action say that all of them end

#### Scenario: Cancel keeps the PTY alive
- **WHEN** the confirmation modal is open
- **AND** the user activates Cancel or presses `Esc`
- **THEN** the modal closes
- **AND** the pane remains visible
- **AND** the PTY remains attached and running

#### Scenario: Confirm tears down the pane
- **WHEN** the confirmation modal is open
- **AND** the user activates "End terminal"
- **THEN** the client sends the explicit terminate signal and the pane's WebSocket closes
- **AND** the underlying PTY is killed by the server
- **AND** the pane is removed from the panel; if it was the last pane, the panel hides

#### Scenario: Keyboard toggle does not prompt
- **WHEN** the user presses the panel toggle keyboard shortcut while the panel is visible
- **THEN** the panel hides without showing a confirmation modal
- **AND** no PTY is terminated

#### Scenario: Exited pane closes without prompting
- **WHEN** a pane's shell process has already exited
- **AND** the user clicks the pane's `End this terminal` button
- **THEN** the pane is removed immediately with no confirmation modal

### Requirement: Touch mode renders one terminal pane at a time

Touch mode SHALL show exactly the active pane, filling the terminal surface, hiding other panes without detaching them. Hidden panes SHALL retain attachment, incoming scrollback, persisted pane records, and split geometry, restored unchanged on desktop. Active-pane keybar sequences, sticky Ctrl, Paste, selection transcript, and terminal find SHALL target the visible pane. The Terminal tab's output badge SHALL reflect any attached pane's output, not just the visible pane's.

#### Scenario: Several attached panes show one
- **WHEN** three panes are attached and the panel renders in touch mode
- **THEN** exactly one pane is visible and fills the terminal surface
- **AND** the other two remain attached to their PTYs

#### Scenario: Hidden panes keep running
- **WHEN** a hidden pane's process emits output
- **THEN** the output lands in that pane's scrollback
- **AND** it is present when the user switches to that terminal

#### Scenario: Keybar addresses the visible pane
- **WHEN** the user taps Control-C in touch mode with several panes attached
- **THEN** the byte reaches the visible pane's PTY only

#### Scenario: Desktop renders the splits again
- **WHEN** a window with three attached panes is viewed in touch mode and then in desktop mode
- **THEN** desktop mode renders all three panes with their stored split geometry

#### Scenario: History is no new output
- **WHEN** an attached terminal's history is replayed after a reload, or a shell nobody has typed into since redraws within a second of an attach or a change of size
- **THEN** the Terminal tab's badge does not show

### Requirement: Touch devices switch terminals from a switcher sheet

Coarse-pointer terminals SHALL provide a keybar-opened switcher sheet listing this window's attached terminals and every server session not shown, offering New terminal and per-session termination. Rows SHALL switch or attach by session state, never take over without explicit Take over. Pane-cap exhaustion SHALL disable New terminal and attach with a reason, not switching. Dismissal SHALL require no choice and restore visible-pane focus; the desktop chooser SHALL NOT render in touch mode.

#### Scenario: Every switcher row identifies its resource and attachment state
- **WHEN** the coarse-pointer switcher lists sessions
- **THEN** each row carries the session label, coarse age, and visible, attached-in-this-window, detached, or attached-elsewhere state
- **AND** selecting a visible or attached row makes that pane visible; selecting a detached row attaches a new pane and makes it visible

#### Scenario: Termination applies to every listed resource
- **WHEN** a user terminates any listed session, including one not shown in this window
- **THEN** its server resource is removed
- **AND** terminating the visible pane selects another attached pane, or closes the panel if none remains

#### Scenario: New terminal creates before it attaches
- **WHEN** the user activates New terminal
- **THEN** the server creates a terminal resource before attaching a pane to it

#### Scenario: Switching between two attached terminals
- **WHEN** two panes are attached in touch mode and the user opens the switcher and selects the hidden terminal
- **THEN** that pane becomes the visible pane with its scrollback intact
- **AND** the sheet closes and focus lands in the now-visible pane

#### Scenario: Attaching a detached session from the switcher
- **WHEN** the switcher lists a detached session and the user selects it
- **THEN** a pane attaches to that session and becomes visible

#### Scenario: Creating a terminal from the switcher
- **WHEN** the user activates New terminal
- **THEN** the server creates a PTY, a pane attaches to it, and it becomes the visible terminal

#### Scenario: Taking over is explicit on touch
- **WHEN** the switcher lists a session attached by another window and the user selects its row
- **THEN** no attachment occurs
- **AND** transfer happens only when the user activates that row's Take over action

#### Scenario: Terminating the visible terminal
- **WHEN** the user terminates the visible terminal from the switcher and another attached pane exists
- **THEN** the resource is deleted and the remaining pane becomes visible

#### Scenario: Terminating the last terminal
- **WHEN** the user terminates the only attached terminal from the switcher
- **THEN** the resource is deleted and the terminal panel closes

#### Scenario: Pane cap disables creation
- **WHEN** the window already shows the maximum number of panes
- **THEN** New terminal and attach actions are disabled with a stated reason
- **AND** selecting an attached terminal still switches to it

#### Scenario: Dismissing without choosing
- **WHEN** the user dismisses the switcher without selecting a row
- **THEN** the visible terminal is unchanged and regains focus

#### Scenario: Touch mode never shows the desktop chooser
- **WHEN** a decision that would render the desktop session chooser arises in touch mode
- **THEN** the switcher is presented instead

#### Scenario: Where the switcher starts
- **WHEN** the switcher opens
- **THEN** focus is on the first terminal the user can switch to, else on New terminal, else on the heading, and never on Kill

### Requirement: Same-tab navigation preserves workspace terminal state

Same-tab reload, workspace round trips, and history restoration SHALL preserve each workspace's per-tab visibility and pane references independently, in browser tabs and installed PWAs. Leaving SHALL release connections without terminating shells or recording user-hidden state. Returning to previously visible, live, unclaimed PTYs SHALL restore the panel and same shells automatically, without takeover or replacement. Hidden terminals SHALL stay hidden. Restoration SHALL NOT steal keyboard focus.

#### Scenario: Reload restores a running terminal
- **WHEN** a user reloads a workspace with a visible terminal and a live shell that no other client claims
- **THEN** the terminal becomes visible and interactive with the same shell state
- **AND** the user does not need to open Terminal or activate Take over

#### Scenario: Workspace round trip restores multiple panes
- **WHEN** the user leaves workspace A with multiple visible terminal panes, opens workspace B, and returns to A in the same tab
- **AND** A's shells remain alive and unclaimed
- **THEN** A restores its pane arrangement and reconnects those shells without creating additional PTYs
- **AND** A's stored dock, dimensions, and display mode remain in effect

#### Scenario: Visibility belongs to each workspace
- **WHEN** A has a visible terminal and B has a hidden terminal in the same tab
- **AND** the user switches from A to B and back
- **THEN** B's terminal stays hidden and A's terminal is restored visible

#### Scenario: Browser restores a cached page
- **WHEN** browser history restores a workspace page after its terminal connections were released on departure
- **THEN** the visible terminal reconciles its saved panes with live inventory and resumes available shells
- **AND** obsolete connection callbacks do not remove the restored panes or hide the panel

#### Scenario: Reload keeps the selected terminal
- **WHEN** the user selected the first of two terminals and reloads
- **THEN** the first is the active pane again, also in touch mode, whose title and switcher name it

## ADDED Requirements

### Requirement: The keyboard can leave the terminal
Ctrl+Shift+Up (also Cmd+Shift+Up) in a terminal pane SHALL move focus to the panel's first control. Tab, Escape and Ctrl with a letter SHALL still reach the shell, except where Escape closes an open terminal dialog, sheet or drawer, or leaves a chosen fullscreen or touch mode's Terminal tab. The panel header SHALL show the key while a pane has focus and there is room, and the terminal's accessible description SHALL state it.

#### Scenario: Leaving for the toolbar
- **WHEN** a pane has focus and the user presses Ctrl+Shift+Up
- **THEN** the panel's first control has focus and nothing reaches the shell
- **AND** Tab moves on through the panel's controls

#### Scenario: A terminal docked right
- **WHEN** a pane has focus and the header, at least 320px wide, has no room for the sentence
- **THEN** it shows the key alone, whose tooltip says that it leaves the terminal

### Requirement: Touch mode says which terminal is shown
While several terminals are attached in touch mode, the panel's title SHALL say which one is shown and how many there are, and the terminal switcher SHALL number this window's terminals the same way.

#### Scenario: Two shells on a phone
- **WHEN** two shells are attached and the second is shown
- **THEN** the title reads `Terminal 2 of 2`, and the switcher lists `1 · bash` and `2 · bash`
- **WHEN** one of them ends
- **THEN** the title reads `Terminal`

### Requirement: Hiding the terminal returns focus
Hiding or closing the terminal while focus is in it SHALL return focus, and the text selection, to where they were before the user went to the terminal.

#### Scenario: A quick look at the terminal
- **WHEN** the user writes in the chat composer, presses Ctrl+`, and presses it again
- **THEN** the composer has focus with the same caret or selection

#### Scenario: The origin is gone
- **WHEN** the control that had focus no longer shows
- **THEN** focus goes to a visible Terminal toggle, not to the page body
