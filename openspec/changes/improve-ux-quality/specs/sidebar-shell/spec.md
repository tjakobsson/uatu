## ADDED Requirements

### Requirement: The sidebar offers project search by name
The sidebar SHALL show a control labelled `Search in files`, in desktop and touch mode, whose tooltip names the platform's shortcut (⇧⌘F or Ctrl+Shift+F). Activating it SHALL open and focus the Search pane. The default pane set stays unchanged.

#### Scenario: Searching with the pane hidden
- **WHEN** a user with the default panes activates `Search in files`
- **THEN** the Search pane appears and its query field has focus

### Requirement: The panes menu can be dismissed
The sidebar panes menu SHALL close on Escape, returning focus to its button, and on a press outside it. In an expanded desktop sidebar with room, its button SHALL read `Panes`.

#### Scenario: Escape and outside press
- **WHEN** the panes menu is open and the user presses Escape, or presses elsewhere
- **THEN** the menu closes, and after Escape its button has focus

### Requirement: The sidebar lists the keyboard shortcuts
In desktop mode the sidebar's header SHALL hold a `Keyboard shortcuts` button beside the panes menu's. It SHALL open a short list of the app's shortcuts in the platform's notation, what each does in one column and its keys, never broken over lines, in another. It SHALL close as the panes menu does.

#### Scenario: Looking up a shortcut
- **WHEN** a desktop user activates `Keyboard shortcuts`
- **THEN** the list, grouped by where each works, names the keys for project search, find, the next and previous match, moving from a filter to its list, moving between changes, sending or steering, queuing a chat message and, where there is a terminal, showing, splitting and leaving it
- **AND** touch mode, which has no keyboard to speak of, does not show the button

### Requirement: Chat has an entry beside the terminal's
In desktop mode the sidebar and its rail SHALL each hold a `Chat` toggle beside the Terminal's, as a second way to the panel that the strip at the work row's edge opens. It SHALL say through `aria-pressed` whether Chat shows, and carry the strip's mark.

#### Scenario: Opening Chat from the sidebar
- **WHEN** the user activates the sidebar's or the rail's `Chat` with the panel collapsed
- **THEN** the panel opens and has focus, an open drawer closes, and both toggles read as pressed
- **AND** activating it again collapses the panel

#### Scenario: A conversation waits
- **WHEN** a conversation in this workspace needs an answer
- **THEN** both toggles show the amber mark, and their names and tooltips say what waits

### Requirement: A hidden Files pane says how it comes back
While the Files pane is hidden, the pane stack SHALL hold a `Files is hidden.` row with `Show files`, in desktop and touch mode.

#### Scenario: Showing files again
- **WHEN** the user has hidden Files, on a phone too, and activates `Show files`
- **THEN** Files is shown and expanded, with focus in it, and the row is gone

### Requirement: The first paint has the sidebar's layout
The page SHALL first paint the sidebar with its stored or default width, collapse choice and panes, and SHALL keep the places of the workspace switcher and the terminal's buttons until the server has answered.

#### Scenario: Loading a workspace
- **WHEN** a Hub's workspace page loads, with the sidebar open, collapsed or narrowed to its rail
- **THEN** no control above the panes, and no pane header, moves or resizes between the first paint and the finished page
- **AND** a workspace that had no terminal at the last load keeps no place for its buttons

### Requirement: A hidden pane can be brought back at once
Hiding a pane with its own control SHALL show a notice in the sidebar for about eight seconds, naming the pane and offering Undo. Undo SHALL show the pane again and put focus on its hide control.

#### Scenario: Undo a hidden pane
- **WHEN** the user hides Files and activates `Undo`
- **THEN** Files is shown again and its hide control has focus

#### Scenario: The notice covers no folded pane
- **WHEN** a pane is hidden and folded panes' headers stand at the foot of the sidebar
- **THEN** the notice shows above them, over the last open pane, and every header can be pressed

#### Scenario: Hiding with the keyboard
- **WHEN** the user hides a pane from the keyboard
- **THEN** focus moves to `Undo`, not to the page body

### Requirement: The filename filter leads to its matches
From the Files filename filter, ArrowDown SHALL move focus into the list: to the first match of a query, or to the open file (else the first row) without one. Enter SHALL open the first match. A query with no counted match SHALL say what was searched, naming the query, and under Changed SHALL say only changed files were searched and offer to search all files, elsewhere to search in the files for the same text.

#### Scenario: Seeing why a file matches
- **WHEN** the query `telltale` matches the middle or the end of a name too long for its row
- **THEN** the matched part is highlighted and in view, in the tree and in Recent, once the name has taken the row's empty lanes

#### Scenario: Back to the filter
- **WHEN** the first row of the tree or of Recent, or the first match of a query, has focus and the user presses ArrowUp
- **THEN** the filter field has focus and its query stands

#### Scenario: Keyboard from the filter
- **WHEN** the user types `setup` and presses Enter
- **THEN** the first matching file in the view's order opens

#### Scenario: ArrowDown without a query
- **WHEN** the filter is empty, `README.md` is open and listed, and the user presses ArrowDown in the field
- **THEN** the row of `README.md` has focus, in the tree and in Recent alike

#### Scenario: Nothing changed matches
- **WHEN** Changed is selected and no changed file matches `setup`
- **THEN** Files reads `No changed files match “setup”.` with `Search all files`
- **AND** activating it selects All and keeps the query

#### Scenario: Escape in the filtered list
- **WHEN** a query filters the tree or Recent and the user presses Escape in the list
- **THEN** the query is empty, the count is of all files and the list shows all files

#### Scenario: The panes stay put while filtering
- **WHEN** Search shows results, the user types in the filename filter, and Files lists fewer rows
- **THEN** no pane changes height and the field stays where it is, until the filter is empty and has lost focus

#### Scenario: Escape in the field
- **WHEN** the filter field holds a query and the user presses Escape in it
- **THEN** the query, the count and the list are cleared together and the field keeps focus

#### Scenario: The filter hides the file that opens
- **WHEN** a file the query leaves out opens while the query stands, for example from a search result or by Follow
- **THEN** Files names that file as hidden by the filter and offers `Clear filter`, and a screen reader hears it once
- **AND** activating it clears the query and focuses the file's row
- **AND** typing a query that leaves out the file already open says nothing

### Requirement: Change Overview takes its content's height
A Change Overview pane the user has not resized SHALL take the height its content needs, and give way to no other pane. When the panes do not fit at all, it SHALL scroll.

#### Scenario: Room for the whole overview
- **WHEN** the sidebar has room and no stored height
- **THEN** Change Overview shows all of its rows without scrolling and Files takes the rest

#### Scenario: Other panes open
- **WHEN** Search with results or Git Log is open beside Change Overview at 1440 by 900
- **THEN** no line of Change Overview is cut

#### Scenario: Opening the details
- **WHEN** the user opens or closes the details of Change Overview
- **THEN** the pane takes the new height of its content

### Requirement: Sidebar controls and text stay usable
Sidebar pane actions, filter segments, search hits and the connection control SHALL have a hit area at least 24px in desktop mode and 44 points in touch mode. Sidebar text SHALL be at least 11 points. Everything in the sidebar SHALL start on one inset.

#### Scenario: Touch targets
- **WHEN** the Files tab is shown in touch mode
- **THEN** those controls and the search control answer a tap over at least 44px of height

#### Scenario: A page that rests below scale 1
- **WHEN** the Files tab or the switcher is shown on an iPhone Duo, whose pages rest at 0.75
- **THEN** rows, controls and text are larger in CSS pixels by the same share, so they keep their size in points

#### Scenario: One inset
- **WHEN** the sidebar is shown with every pane open
- **THEN** the header, the Follow and tools rows, each pane's title, its controls and its rows' text start at the same distance from the edge; a row's highlight may run past it

### Requirement: The sidebar is a drawer in a narrow desktop window
In desktop mode at 900 CSS pixels and below, Preview SHALL be visible and fill the window's height, and the sidebar SHALL show as its rail. The rail's expand control SHALL open the sidebar as a drawer over the work area, which does not move. Opening and closing the drawer SHALL NOT change the stored collapse preference.

#### Scenario: A narrow window shows Preview
- **WHEN** a desktop window loads or is narrowed to 900 pixels or less
- **THEN** Preview fills the height beside the rail, and the page itself does not scroll

#### Scenario: Dismissing the drawer
- **WHEN** the drawer is open and the user presses Escape, presses outside it, or uses its close control
- **THEN** it closes and focus returns to the rail's expand control
- **AND** in Search's or the filename filter's field, Escape clears a query first; in Search's empty field focus returns to where the search was opened from

#### Scenario: Choosing a file closes the drawer
- **WHEN** the user opens a document, a search result or a commit from the drawer
- **THEN** the drawer closes and Preview shows it with focus
- **AND** expanding a directory, changing a filter or resizing a pane leaves the drawer open

#### Scenario: The drawer is modal over the work area
- **WHEN** the drawer is open
- **THEN** the work area behind it is dimmed and takes no focus or input

#### Scenario: The drawer and the layout suggestion
- **WHEN** the drawer is open in a window narrow enough for the `Narrow window: switch to touch layout?` bar
- **THEN** the drawer ends above the bar, so no row with focus is under it

#### Scenario: A short or zoomed window
- **WHEN** the open panes need more height than the drawer has
- **THEN** the panes scroll under the drawer's header, which stays whole with its logo and title, and every open pane keeps its minimum
- **AND** opening the drawer or moving focus in it does not scroll the header; only where large text makes the header itself leave no room for the panes does the drawer scroll as one

#### Scenario: Widening the window
- **WHEN** the window grows past 900 pixels
- **THEN** the sidebar is a column again, expanded or collapsed as last chosen there

### Requirement: An empty pane says what it is for
A sidebar pane with nothing to show SHALL say so in words a newcomer understands. A header control that is hidden SHALL take no room and no focus.

#### Scenario: Usage without a report
- **WHEN** no plan usage has been read
- **THEN** Usage says that it shows how much of the plan's limits is used, and either that nothing was read yet, with the read control, or, where no agent can be asked, that it waits for an agent to report it, without the control

#### Scenario: A workspace without files
- **WHEN** Files has no file to list and no filename query
- **THEN** it says `No files in this workspace yet.`, or that the Files options hide every file

## MODIFIED Requirements

### Requirement: The Files pane's chrome is one header row and one toolbar row
The Files pane SHALL spend one header row (title, count, options and pane actions) and one slim toolbar row (All / Recent / Changed and the filename filter) before its tree or Recent list. Recent rows SHALL be one line each. The build identifier SHALL sit under the connection status in the sidebar header in desktop mode, not in a footer row.

#### Scenario: Desktop Files pane
- **WHEN** the Files pane is shown at the default sidebar width
- **THEN** the header row holds the title, the count and the pane actions, and one toolbar row under it holds the view control and the filter field
- **AND** the toolbar wraps to a second row only when the sidebar is too narrow for both
- **AND** the filter's clear control shows inside the field only while it holds text

#### Scenario: Touch Files pane
- **WHEN** the Files pane is shown in touch mode
- **THEN** the filter is a search button at the toolbar's end until it is opened or holds a query; opening it focuses the field, and leaving it empty (or Escape on an empty field) folds it again

#### Scenario: Recent rows
- **WHEN** Recent lists files at any width
- **THEN** each row is one line, about 32px tall on desktop and 44px in touch mode: the filename, its containing path muted and truncated, and the write age
- **AND** the list's windowing uses the same row height

### Requirement: Display build identifier in the browser UI
The sidebar header in desktop mode, and the workspace switcher's footer in touch mode, SHALL display a build identifier derived from build-time metadata. Compiled releases MUST include embedded semantic version and short git commit sha; local development (for example `bun run dev`) MUST include current branch and short commit sha. Missing development git metadata MUST use `main` paired with `unknown`, not hide the field.

#### Scenario: Development metadata cannot supply an identifier
- **WHEN** git metadata is unavailable during a development run
- **THEN** the header MUST still display the build identifier using branch placeholder `main` and commit placeholder `unknown`

#### Scenario: Release build shows version and commit
- **WHEN** a user opens the browser UI served from a compiled release binary
- **THEN** the header shows `v<version> · <shortsha>` using the embedded metadata

#### Scenario: Local dev run shows branch and commit
- **WHEN** a user opens the browser UI while running `uatu` from source with git available
- **THEN** the header shows `<branch>@<shortsha>`

#### Scenario: Local dev run without git still shows an identifier
- **WHEN** a user opens the browser UI while running `uatu` from source and git metadata cannot be read
- **THEN** the header shows `main@unknown`

### Requirement: Sidebar interaction never moves keyboard focus out of the sidebar

Sidebar interaction SHALL leave keyboard focus where the user put it, whether
that interaction is selecting a document in the tree or operating any pane
control. The sidebar SHALL NOT move focus into the preview as a side effect of
selection, so whatever keyboard interaction the tree provides remains available
to the user who just clicked in it.
Only the narrow-window drawer, which closes when it opens a document, a search
result or a commit, gives focus to the Preview it covered.

#### Scenario: Focus stays in the tree after a selection

- **WHEN** the user clicks a file in the tree while the sidebar is a column
- **THEN** the active element is still within the sidebar, not the preview

#### Scenario: Pane controls do not steal focus

- **WHEN** the user collapses or resizes a sidebar pane
- **THEN** keyboard focus is not moved into the preview

### Requirement: Organize sidebar content into resizable panes
The expanded sidebar SHALL be a pane stack including `Change Overview`, `Files`, and `Git Log`, available regardless of session state with visibility toggles via the per-pane visibility menu. The `Files` tree MUST preserve document selection and `follow-mode` interaction. Persistence, scrolling, and separation from whole-sidebar controls SHALL follow the rules below.

#### Scenario: Pane arrangement is changed and restored
- **WHEN** a user changes pane visibility, collapsed state, or vertical sizing and reloads in the same browser for that origin
- **THEN** those preferences SHALL persist under one set of storage keys without per-Mode partitioning

#### Scenario: Sidebar and preview layout preserve independent scrolling and controls
- **WHEN** the browser UI is displayed, whether or not pane preferences changed
- **THEN** the pane stack SHALL fill available expanded-sidebar height and MUST NOT force whole-sidebar body scrolling, except where the open panes' minimum heights do not fit together
- **AND** pane and preview-overflow scrollbars SHOULD be thin and visually light while discoverable
- **AND** existing whole-sidebar collapse/expand controls MUST remain separate from per-pane visibility/collapse controls

#### Scenario: Tree-library internals determine Files behavior
- **WHEN** `@pierre/trees` handles directory expansion, binary-entry presentation, or future row annotations such as relative-time labels
- **THEN** the `document-tree` capability governs those behaviors rather than this requirement, which does not assert their survival across the library swap

#### Scenario: Sidebar opens with default panes
- **WHEN** a user opens the browser UI with no pane preferences stored
- **THEN** the expanded sidebar shows `Change Overview`, `Files`, and `Git Log` panes
- **AND** the `Files` pane contains the document tree for watched roots

#### Scenario: Selecting a document from the Files pane
- **WHEN** a user selects a non-binary document from the `Files` pane tree
- **THEN** the preview loads that document
- **AND** Follow mode is disabled (Rule A of the `follow-mode` capability)

#### Scenario: Pane visibility can be changed and restored
- **WHEN** a user hides a sidebar pane
- **THEN** that pane is removed from the expanded sidebar stack
- **AND** a sidebar panels control allows the user to show that pane again

#### Scenario: Pane size can be adjusted
- **WHEN** a user resizes one sidebar pane relative to another
- **THEN** the pane stack updates the affected pane heights
- **AND** the pane stack remains within the current expanded-sidebar height
- **AND** the updated pane sizes persist across reloads in the same browser for that origin

#### Scenario: Pane content scrolls inside its allocated pane
- **WHEN** pane content exceeds that pane's allocated height
- **THEN** that pane body scrolls internally
- **AND** the whole sidebar body does not gain a scrollbar while the open panes' minimum heights fit
- **AND** the scrollbar is thinner and lighter than the default heavy pane treatment where platform styling allows it

#### Scenario: Spare height is assigned to the Files pane
- **WHEN** the expanded pane stack has more vertical space than fixed contextual panes require
- **THEN** the `Files` pane receives the spare space
- **AND** the `Git Log` pane does not show excessive empty space beneath its content

#### Scenario: Whole-sidebar collapse remains separate
- **WHEN** a user collapses the whole sidebar
- **THEN** the sidebar shrinks to the existing narrow rail
- **AND** per-pane visibility and sizing preferences are preserved for when the sidebar is expanded again

### Requirement: The sidebar hosts a Usage pane in the pane stack
The sidebar SHALL include a Usage pane, hidden by default, with the existing pane-stack collapse, hide, resize, and panels-menu restore behavior and persisted visibility/height across reloads. It SHALL display last-known plan usage and offer a read-now control under the freshness and session-lifecycle rules below.

#### Scenario: A client loads an existing plan-usage report
- **WHEN** the client loads
- **THEN** Usage SHALL immediately show the workspace's last-known windows, each with name, percentage used, and reset time, plus read time and elapsed age, without waiting for a conversation to open or turn to end
- **AND** if no report has ever been read, an empty state SHALL offer the read control

#### Scenario: An existing Usage report ages or a newer report arrives
- **WHEN** the pane's report becomes older than ten minutes or any Claude Code conversation supplies a newer report
- **THEN** an older-than-ten-minutes report SHALL remain readable and be marked stale
- **AND** every newer report SHALL update the pane's last-known windows, names, percentage used, reset times, read time, and elapsed age

#### Scenario: Usage is read on demand or a stale pane is opened
- **WHEN** the user activates the pane's read-now control
- **THEN** the same rules as the chat readout SHALL apply: a live Claude Code session answers without interruption, an idle conversation is started and retired for the read, the control shows an in-flight read, and failure keeps figures and states why

#### Scenario: Opening stale Usage refreshes without a read-now activation
- **WHEN** a stale pane is opened while a Claude Code session is live
- **THEN** it SHALL refresh through that session unasked

#### Scenario: The plan readout offers to reveal Usage independently of reads
- **WHEN** the chat plan readout is open beside a displayed sidebar
- **THEN** the readout SHALL offer a control revealing Usage

#### Scenario: Usage pane behaves like its siblings
- **WHEN** the user collapses, hides, and then restores the Usage pane from the panels menu
- **THEN** it behaves identically to the Files and Git Log panes and its state persists across a reload

#### Scenario: Pinning from the readout reveals the pane
- **WHEN** the plan readout is open beside a displayed sidebar and the user activates its keep-in-sidebar control
- **THEN** the Usage pane becomes visible and expanded without disturbing the other panes' persisted state

#### Scenario: The pane follows the newest report
- **WHEN** a Claude Code conversation reports fresh plan usage after a turn or a read
- **THEN** the Usage pane shows those figures without the user reselecting anything

#### Scenario: The pane survives a reload
- **WHEN** the client reloads or returns to the workspace and no turn has ended since the last report
- **THEN** the Usage pane shows the last-known windows with the time they were read and how long ago

#### Scenario: A stale report says so
- **WHEN** the pane's report was read more than ten minutes ago
- **THEN** its figures remain shown and are marked stale

#### Scenario: The pane reads on demand
- **WHEN** the user activates the pane's read control
- **THEN** the control shows the read in flight
- **AND** the pane shows the refreshed windows with a new read time when it completes

#### Scenario: A failed read keeps the pane's figures
- **WHEN** the pane's read fails
- **THEN** the last-known windows remain shown
- **AND** the pane states that the read failed and why

#### Scenario: No report yet
- **WHEN** no plan usage has ever been read in this workspace
- **THEN** the Usage pane states that nothing has been read yet and offers the read control, or, where no agent can be asked, that it waits for one

### Requirement: Animate the live connection indicator
The sidebar connection indicator SHALL communicate the current live-channel state with labels, tooltip, and a subtle connected pulse. It MUST reflect authoritative state, distinguish recovery from a stopped Hub session, and respect reduced motion. Placement, lifecycle transitions, and independence from Chat and Mode SHALL follow the rules below.

#### Scenario: The channel connects or begins recovery
- **WHEN** the current live channel has supplied authoritative state that the UI received and applied
- **THEN** the indicator SHALL subtly pulse to distinguish live state from a static label, and its label MUST read `Connected`
- **AND** the pulse MUST be disabled for operating-system reduced motion

#### Scenario: Initial connection and recovery have distinct pending labels
- **WHEN** the first successful connection has not occurred
- **THEN** the indicator's label MUST be `Connecting`
- **WHEN** the connection is recovering
- **THEN** its label MUST be `Reconnecting` without animation
- **AND** the pulse MUST stop when the channel enters reconnecting state
- **AND** it MUST remain reconnecting until a current replacement supplies authoritative state, then return immediately to connected without waiting for a file change

#### Scenario: Hub session state distinguishes stopped from unreachable
- **WHEN** a hub-served channel is not confirmed live
- **THEN** the label MUST be `Stopped` if the hub reports the current session not running, sourced from the activity topic prompting a read of Hub workspace state
- **AND** a stopped session MUST NOT read `Reconnecting`, which is reserved for transport gaps or an unreachable child of a running session
- **AND** a running session whose child is momentarily unreachable SHALL stay `Reconnecting`
- **AND** a start from anywhere SHALL clear `Stopped` via the stream without reload

#### Scenario: Connection chrome is displayed beside independent Chat status
- **WHEN** the shell renders its connection indicator
- **THEN** it SHALL be inside the sidebar header beneath the `UatuCode` wordmark (beside it or the logo in touch mode), not per-document preview controls; sidebar collapse MAY hide it with the chrome
- **AND** its hover tooltip MUST describe the current UatuCode backend connection state, for example `Connected to the UatuCode backend` or `The workspace session is stopped`
- **AND** label and animation MUST NOT vary by Mode-equivalent state because the SPA is single-mode
- **AND** on Hub pages it SHALL reflect brokered-stream transport and the current workspace's applied `document` state; Chat-topic resync or unavailability MUST NOT change it, and Chat status SHALL remain in Chat

#### Scenario: A page is served directly without a Hub
- **WHEN** a directly served page displays connection state without a Hub
- **THEN** it never shows `Stopped`

#### Scenario: A Chat topic resyncs independently of shell connection rendering
- **WHEN** a Chat topic reports scoped resync or unavailability
- **THEN** it MUST NOT change the shell connection indicator, and Chat transport status SHALL remain scoped to the Chat surface

#### Scenario: The indicator pulses while connected to the server
- **WHEN** the browser UI's current event channel supplies authoritative state that the client applies
- **THEN** the connection indicator displays a pulsing animation labeled `Connected`
- **AND** the indicator's hover tooltip reads `Connected to the UatuCode backend`

#### Scenario: Reconnecting stops the pulse
- **WHEN** the browser UI's event channel reports an error and enters a reconnecting state
- **THEN** the indicator stops pulsing
- **AND** the label reads `Reconnecting`
- **AND** the hover tooltip describes the reconnecting state

#### Scenario: Successful recovery clears reconnecting immediately
- **WHEN** a replacement event channel supplies and applies its authoritative state
- **THEN** the indicator returns to `Connected` without waiting for a watched file to change
- **AND** an older recovery attempt cannot return the indicator to a stale state

#### Scenario: A stopped session reads Stopped, not Reconnecting
- **WHEN** the viewed workspace's session is stopped from the dashboard or another device while its page is open
- **THEN** the indicator's label changes to `Stopped` without the page reloading
- **AND** the indicator does not pulse
- **AND** the hover tooltip says the workspace session is stopped

#### Scenario: An unreachable child of a running session stays Reconnecting
- **WHEN** the stream reports the current workspace not running but the hub's workspace state still lists its session as running
- **THEN** the indicator reads `Reconnecting`
- **AND** no start is offered

#### Scenario: A start from elsewhere clears Stopped
- **WHEN** a stopped session whose page reads `Stopped` is started from the dashboard or another device
- **THEN** the page's indicator leaves `Stopped` from the stream update and returns to `Connected` once the replacement state is applied, without a reload

#### Scenario: Chat status does not misrepresent document connectivity
- **WHEN** a chat topic on the brokered stream requires a resync while the stream and its `document` topic remain confirmed live
- **THEN** the shell connection indicator remains `Connected`
- **AND** Chat reports its own status within the Chat surface

#### Scenario: Reduced-motion users see no animation
- **WHEN** the operating system reports a reduced-motion preference
- **THEN** the indicator does not pulse even while connected
- **AND** the live state is still communicated (e.g. via color and label)

#### Scenario: Indicator lives under the UatuCode wordmark
- **WHEN** the SPA renders the sidebar header
- **THEN** the connection indicator is rendered inside `.sidebar-header > .brand > .brand-text`, immediately below the `UatuCode` wordmark; in touch mode it follows the wordmark, or the logo where the row has no room for the name
- **AND** the connection indicator is NOT rendered in the preview toolbar

#### Scenario: Indicator hides when the sidebar is collapsed
- **WHEN** a user collapses the sidebar
- **THEN** the connection indicator is no longer visible (it lives inside the sidebar chrome that the collapse hides)
- **AND** the rail shows its dot under the expand control, in the same colour for each state (amber while reconnecting), with the same tooltip, accessible name and action

### Requirement: Collapse and expand the sidebar
The browser UI SHALL provide a control to collapse the sidebar to a narrow rail and a control (or the same toggled control) to restore full width. The preference SHALL persist across reloads in the same browser for that origin; the preview MUST use freed width. The rail SHALL expose Files, Search, Follow, Terminal and Chat with the state and access behavior below.

#### Scenario: Collapsed-sidebar controls are used by pointer or keyboard
- **WHEN** the sidebar is collapsed
- **THEN** rail Follow and Terminal toggles SHALL drive the same state as expanded-sidebar counterparts without requiring expansion or a keyboard shortcut, including on touch devices
- **AND** each toggle MUST be pointer- and keyboard-reachable and reflect its current state: `aria-pressed` mirrors `followEnabled`, and the terminal control mirrors panel visibility

#### Scenario: What the rail's buttons are called
- **WHEN** the rail is shown
- **THEN** each button has an accessible name and a tooltip, which gives its shortcut where it has one, and a short label under its icon
- **AND** at 480 CSS pixels wide or 420 high and below, or when large text leaves as little room, the rail is narrower and drops the labels

#### Scenario: Files and Search from the rail
- **WHEN** the user activates the rail's Files or Search
- **THEN** the sidebar expands, or opens as a drawer in a narrow window, with that pane shown and expanded
- **AND** focus is in that pane: in the search field, or on Files' filter, whose field takes no focus where that would raise a software keyboard

#### Scenario: Collapsing hides the document list
- **WHEN** a user clicks the sidebar collapse control
- **THEN** the sidebar shrinks to a narrow rail showing the expand control and the connection dot, then Files and Search, the workspace switcher in a Hub, and the Follow, Terminal and Chat toggles
- **AND** the preview pane grows to fill the freed width

#### Scenario: Toggling the terminal from the rail
- **WHEN** the sidebar is collapsed and the user activates the rail's Terminal toggle
- **THEN** the terminal panel shows (or hides) exactly as the expanded sidebar's Terminal control would
- **AND** the sidebar remains collapsed

#### Scenario: Toggling Follow from the rail
- **WHEN** the sidebar is collapsed and the user activates the rail's Follow toggle
- **THEN** `followEnabled` flips exactly as the sidebar-header Follow chip would flip it
- **AND** the rail toggle's pressed state reflects the new value

#### Scenario: Sidebar collapse persists across reloads
- **WHEN** a user collapses the sidebar and then reloads the page in the same browser
- **THEN** the sidebar is still collapsed after the reload

#### Scenario: Expanding restores the document list
- **WHEN** a user clicks the expand control on a collapsed sidebar
- **THEN** the document list returns to its previous width

#### Scenario: Focus follows the control
- **WHEN** the user collapses or expands the sidebar with its control
- **THEN** focus moves to the control that undoes it

#### Scenario: The sidebar yields its column to Chat
- **WHEN** Chat is open and the work row is too narrow for a comfortable Preview beside it
- **THEN** the sidebar shows as its rail while that lasts, and the stored preference is unchanged
- **AND** the column returns when Chat closes or the row grows
- **AND** expanding the sidebar meanwhile shows it, until Chat is opened again
- **AND** where that folded Chat away for want of room, opening a file, a search result or a commit from the sidebar brings both back as they were: Chat beside Preview, and the sidebar as its rail

### Requirement: Render repository change context in the Change Overview pane
`Change Overview` SHALL render available repository/change-context data and MUST show Git membership, the number of changed files and the resolved compare anchor in one summary line, with branch or detached commit, uncommitted state, base and untracked presence in a disclosure below it. A count above zero SHALL lead to the files it counts. It MUST show `.uatu.json` parsing warnings and a clear unavailable or non-git message rather than fail.

#### Scenario: Change Overview summarizes a workspace's changes
- **WHEN** Change Overview is displayed, whether or not repository and changed-files data are available
- **THEN** the sidebar MUST NOT list raw mechanical statistics such as touched-line count, diff-hunk count, or directory spread
- **AND** the pane MUST NOT render a review-burden score, level, meter, or score explanation; no such concepts exist
- **AND** when the workspace contains at least one untracked entry, the pane MUST render, in its details, a count-free categorical presence indicator answering the workspace-state question "are there untracked files at all?" over the changed-files list
- **AND** no untracked entries MUST mean no such indicator is rendered

#### Scenario: Git-backed change has repository data
- **WHEN** the browser receives repository metadata and a computed changed-files context
- **THEN** the `Change Overview` pane reads like `3 changed files compared with main`, naming the repository first when there are several
- **AND** activating `3 changed files` shows Files with Changed selected and no filename query, the first changed file focused
- **AND** a `Repository details` button beside the line shows the branch or detached commit, whether there are uncommitted changes, and the base with where it came from
- **AND** the details stay open or closed, and keep focus, while the data refreshes
- **AND** the pane does not show raw mechanical statistics such as `Touched lines`, `Diff hunks`, or `Directory spread`
- **AND** the pane renders no score, level pill, or meter

#### Scenario: Plain words for the base
- **WHEN** the base is a fallback rather than the remote's default branch
- **THEN** the details say so in plain words, like `main (no remote default found)`, and without any base the compare control says that both choices show uncommitted changes

#### Scenario: Watch root has no git repository
- **WHEN** the browser receives a non-git repository state for the watched root
- **THEN** the `Change Overview` pane says that the folder is not in a Git repository and so has no changes to show, without repeating the only workspace's name
- **AND** the document preview and `Files` pane remain usable

#### Scenario: Configuration warnings are surfaced
- **WHEN** `.uatu.json` parsing produces a warning such as an invalid value
- **THEN** the `Change Overview` pane displays that warning
- **AND** the pane still renders the available repository data

#### Scenario: Untracked categorical indicator appears when untracked files are present
- **WHEN** the changed-files list received by the browser contains at least one entry with the untracked status
- **THEN** the `Change Overview` pane renders a categorical indicator that the change includes untracked files
- **AND** the indicator does not display a count
- **AND** the rest of the pane (count, branch, commit, uncommitted state, anchor) renders unchanged

#### Scenario: Untracked categorical indicator is absent when no untracked files are present
- **WHEN** the changed-files list received by the browser contains no entries with the untracked status
- **THEN** the `Change Overview` pane does NOT render the untracked categorical indicator
- **AND** the pane shows no placeholder, empty row, or "0 untracked" affordance for that category

#### Scenario: Data on show is being read again
- **WHEN** repository data is already shown and a refresh is slow or has failed
- **THEN** the pane's header reads `Refreshing…` or `Refresh failed`, and the pane's height and content stay as they were

#### Scenario: Repository without a commit
- **WHEN** the watched repository has no commit yet
- **THEN** the pane says that there are no commits yet and that changes and history appear after the first one, not that Git could not be read

### Requirement: Render bounded commit history in the Git Log pane
The `Git Log` pane SHALL render bounded history for the selected or only detected repository. Each visible row MUST show at least short SHA and subject, MUST be a same-origin commit-preview link, and SHALL show commit-time-derived age. The pane SHALL remain available at all times, not gated by Mode, with the history, freshness, and fallback behavior below.

#### Scenario: A reader keeps a bounded Git Log open
- **WHEN** the Git Log is displayed
- **THEN** ages SHALL stay current while the page is open without new or refetched repository data, and row links MUST support standard browser link affordances
- **AND** multiple repositories SHALL be clearly labelled or offer grouping/selection
- **AND** a history-length control SHALL select visible row count from server-bounded data, and the body SHALL scroll internally when rows exceed its allocated height
- **AND** an absent log SHALL produce an empty or unavailable state instead of render failure

#### Scenario: Single repository has commits
- **WHEN** the browser receives a commit log for one detected repository
- **THEN** the `Git Log` pane lists recent commits for that repository
- **AND** each row includes the commit short SHA and subject
- **AND** each row links to a commit preview URL containing that repository id and commit sha

#### Scenario: Commit ages stay current
- **WHEN** the `Git Log` pane is visible and no repository change occurs for several minutes
- **THEN** each row's age advances to reflect the elapsed time
- **AND** keeping the ages current does not request repository data from the server

#### Scenario: Commit history length can be changed
- **WHEN** a user selects a different history length in the `Git Log` pane
- **THEN** the pane updates the visible commit rows to that selected limit
- **AND** the selected history length persists across reloads in the same browser for that origin

#### Scenario: Git Log pane scrolls internally
- **WHEN** the visible commit rows exceed the `Git Log` pane height
- **THEN** the `Git Log` pane body scrolls
- **AND** the pane stack remains within the expanded-sidebar height

#### Scenario: Commit click renders full message in preview
- **WHEN** a user clicks a commit row in the `Git Log` pane without a modifier key and without requesting a new browsing context
- **THEN** the main preview has the commit's subject as its title, once, and the rest of its message below where there is any
- **AND** the preview shows the commit's age, derived from its commit time in the same way
- **AND** Follow mode is disabled
- **AND** the browser URL updates to the commit preview URL
- **AND** a new entry is added to the browser history stack
- **AND** no hover-only popover is required to read the full message

#### Scenario: A commit's page lists its files
- **WHEN** a commit's page is shown
- **THEN** it lists the files the commit changed, a merge against its first parent, with their added and removed lines, up to 200 files and the number not listed
- **AND** a file that still exists and has a preview is a link that opens it; another is plain text
- **AND** the files are read from the server for that commit alone, and a failed read says so without hiding the message

#### Scenario: Commit row supports browser link affordances
- **WHEN** a user uses a browser link affordance on a commit row such as copy link, open in new tab, or a modifier-click
- **THEN** the commit row behaves as a normal same-origin link
- **AND** the SPA click interception does not prevent the browser's requested link behavior

#### Scenario: The commits from the keyboard
- **WHEN** a commit row has focus and the user presses ArrowDown, ArrowUp, Home or End
- **THEN** the next, previous, first or last commit has focus and is in view, and Enter opens it

#### Scenario: Multiple repositories have commits
- **WHEN** the browser receives commit logs for multiple detected repositories
- **THEN** the `Git Log` pane separates or labels commits by repository
- **AND** the user can tell which repository a commit belongs to

#### Scenario: Commit log is unavailable
- **WHEN** no commit log is available for the watched repository context
- **THEN** the `Git Log` pane displays an empty or unavailable state
- **AND** the rest of the sidebar remains usable

#### Scenario: Repository without a commit
- **WHEN** the watched repository has no commit yet
- **THEN** the pane reads `No commits yet.`

### Requirement: Expanded panes keep usable content height
Every expanded pane SHALL keep its fixed chrome (header and any toolbar) plus a minimum content height of a few rows in the desktop stack allocation, in both resize gestures, and whenever the stack height changes. A collapsed pane SHALL show its header row only, and Search without a query its input only.

#### Scenario: Requests that do not fit shrink toward the minimums
- **WHEN** the expanded panes' stored heights exceed the stack
- **THEN** each pane keeps at least its minimum and the space above the minimums is shared in proportion to the stored heights
- **AND** when even the minimums do not fit, each pane keeps its own and the panes scroll under the sidebar's header, which stays in view

#### Scenario: Requests that fit
- **WHEN** the expanded panes' stored heights fit the stack
- **THEN** each pane the user has sized keeps its stored height, and the Files pane (or, when it is folded or hidden, the last expanded pane) takes the spare height

#### Scenario: A collapsed Files pane is its header only
- **WHEN** the Files pane is collapsed, in either mode
- **THEN** neither its toolbar nor its tree shows

#### Scenario: A resize stops at the minimum
- **WHEN** the user drags a pane boundary toward a pane's minimum
- **THEN** that pane stops at its minimum; collapsing the pane remains the way to reclaim its space

#### Scenario: A drag in a fitted stack moves only its boundary
- **WHEN** the user drags a pane boundary, with the resizer or a coarse pointer's header, while the stack is fitted below the stored heights
- **THEN** the boundary follows the pointer, only the two panes beside it change height, and every other pane keeps its fitted height
- **AND** the stored heights are set so the next fit shows the same layout
- **WHEN** the two panes cannot both keep their minimums
- **THEN** the boundary does not move and no height is stored

#### Scenario: The stack refits when its height changes
- **WHEN** the window is resized, the mode changes, or touch mode's Files tab comes forward
- **THEN** the panes are fitted again to the stack's new height
- **AND** the fit leaves the stored heights as the user asked for them, so a window shrunk and then restored shows the panes at their stored heights again

#### Scenario: Files comes first in a stack nobody has sized
- **WHEN** Change Overview, Files and Git Log or Usage are shown and the user has resized none of them
- **THEN** Files gets a comfortable height, about seven rows, before the panes beside it get more than their minimum, also where that makes the panes scroll
- **AND** the minimum of a Change Overview nobody has resized is the height of its content

#### Scenario: Search without a query
- **WHEN** Search is open in the desktop stack with no query
- **THEN** it takes its header and input only, and has no divider of its own
- **WHEN** a query shows results
- **THEN** Search and Files keep usable heights and the other panes, except Change Overview, give way, until the user resizes them or asks for Files
- **AND** Search's results have a comfortable height, about seven rows, also in a short window, where the panes scroll
- **AND** Search takes the height Files has no rows for, which depends on Files' rows alone, so it does not change with the results

#### Scenario: Files asked for by name
- **WHEN** the user activates Files in the rail, `Skip to Files`, or Change Overview's count while other panes are open
- **THEN** where Files already shows about seven rows, no pane changes height
- **AND** otherwise Files gets the height, and the panes beside it go down to their header, their controls and a few lines, Change Overview to its content, with Search ending on a whole row
- **AND** heights the user set stay stored, and apply again once the user searches again, opens or asks for another pane, or reloads
- **AND** a divider dragged meanwhile keeps the layout as it then is

#### Scenario: A divider covers no row
- **WHEN** a pane's rows reach its divider
- **THEN** the divider's whole press area lies below them, so a press on the last row in view opens it

#### Scenario: The last pane shown
- **WHEN** no expanded pane follows a pane
- **THEN** no divider is shown below it

### Requirement: The sidebar hosts a Search pane in the pane stack

The sidebar SHALL include a Search pane participating in the existing pane-stack
behavior: it can be collapsed, hidden, resized while it shows results, and restored from the panels
menu, and its visibility and height SHALL persist across reloads like the other
panes. The pane SHALL be present but may default to hidden, since it is opened
on demand by its shortcut.

#### Scenario: Search pane behaves like its siblings

- **WHEN** the user collapses, hides, and then restores the Search pane from the panels menu
- **THEN** it behaves identically to the Files and Git Log panes and its state persists across a reload

#### Scenario: Shortcut reveals a hidden pane

- **WHEN** the Search pane is hidden and the user opens project search by its shortcut
- **THEN** the pane becomes visible and expanded without disturbing the other panes' persisted state

## REMOVED Requirements

### Requirement: File tree keeps a usable height in the stacked layout
**Reason**: Desktop mode no longer stacks the sidebar above Preview at 900 pixels and below; the sidebar is a drawer there.
**Migration**: See "The sidebar is a drawer in a narrow desktop window", which keeps the file tree's usable height.
