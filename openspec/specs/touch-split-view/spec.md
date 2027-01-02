# touch-split-view Specification

## Purpose
On a touch-mode viewport with room for two panes, show Preview beside the active surface so an unfolded phone or a tablet uses its whole screen, while a phone-sized viewport keeps one surface at a time.

Terms used below. The "usable area" is the layout viewport minus the device's safe-area insets and the tab bar. Where the surfaces use the band beside a status cluster (`touch-navigation`), it starts where they start, 18 points down, and not below the inset. A viewport is "roomy" when its usable area fits one of two shapes: at least 720 points wide and 460 tall with width not less than height, or at least 600 wide and 720 tall with height greater than width. The first shape splits side by side. The second splits stacked. The software keyboard never changes whether a viewport is roomy.

The two shapes are measured in screen points: the usable area in CSS px times the page's resting scale. On a page that rests at scale 1 a point is a CSS px, and the sizes in the scenarios below are given for such a page. An iPhone Duo's installed app rests at 0.75, so its 1268 by 892 CSS px inner display is judged as 951 by 669 points and its 621 by 904 outer display as 466 by 678. Pane sizes, the 320 px and 300 px minimums and the 16 px snap are CSS px.

## Requirements

### Requirement: A roomy viewport shows Preview beside the active surface
On a roomy viewport in touch mode with the split on, when Files, Chat, or Terminal is the active tab, the UI SHALL show that surface and Preview in two panes: side by side with the active surface on the left and Preview on the right, or stacked with Preview on top and the active surface below. When Preview is the active tab, Preview SHALL fill the usable area alone. On a viewport that is not roomy the split SHALL NOT apply. The active-tab rules of `touch-navigation` are unchanged.

#### Scenario: Unfolded iPhone Duo in landscape
- **WHEN** the installed app runs in touch mode on a 951 by 669 viewport with an 84 px right inset, Chat active and the split on
- **THEN** Chat is in the left pane, 475 px wide, ending at the centre line of the viewport
- **AND** Preview is in the right pane, between the centre line and the right inset

#### Scenario: Unfolded iPhone Duo in portrait
- **WHEN** touch mode runs on a 669 by 951 viewport with Files active and the split on
- **THEN** Preview is in the top pane and Files in the bottom pane

#### Scenario: A band beside a status cluster on a viewport nearly square
- **WHEN** touch mode runs on a 740 by 830 viewport with a 90 px top inset and a 56 px tab bar, so that the surfaces have 756 px from where they start in the band
- **THEN** the viewport splits stacked, as the taller-than-wide room the panes get calls for, and not side by side

#### Scenario: Unfolded iPhone Duo in a Safari tab
- **WHEN** Safari shows the app on the inner display at 951 by 585 or at 669 by 867
- **THEN** the split applies, side by side at the first size and stacked at the second
- **AND** the side-by-side split still applies when Safari's bars leave 461 points of usable height in landscape

#### Scenario: Folded iPhone Duo stays single
- **WHEN** touch mode runs on the outer display at 466 by 678 or 382 by 580
- **THEN** only the active surface is shown

#### Scenario: A page that rests below scale 1
- **WHEN** the installed app rests at scale 0.75 and reports 1268 by 892 CSS px unfolded and 621 by 904 folded
- **THEN** the unfolded display splits side by side, with the divider at 634 px
- **AND** the folded display shows only the active surface, though it is over 600 CSS px wide

#### Scenario: A phone in landscape stays single
- **WHEN** touch mode runs on a 956 by 440 viewport
- **THEN** only the active surface is shown

#### Scenario: A tab bar hidden for the keyboard
- **WHEN** touch mode runs on a 950 by 510 viewport with a 56 px tab bar, and the bar hides because a software keyboard is open for Chat's input
- **THEN** only Chat is shown, as before the keyboard

#### Scenario: Two Safari windows side by side stay single
- **WHEN** Safari shows the app in a 385 px wide window on the inner display
- **THEN** only the active surface is shown

#### Scenario: Preview alone
- **WHEN** the user taps the Preview tab on a roomy viewport
- **THEN** Preview fills the usable area and no second pane is shown

#### Scenario: Switching the companion
- **WHEN** Chat and Preview are showing and the user taps the Terminal tab
- **THEN** Terminal replaces Chat in its pane
- **AND** Preview stays in its pane with the same document and scroll position

### Requirement: A split control turns the second pane off and on
On a roomy viewport the tab bar SHALL hold one split control after the four tabs: a pressed toggle with an accessible name and a touch target of at least 44 by 44 CSS px that turns the Preview pane off and on. The split SHALL be on by default side by side and off by default stacked, and the choice SHALL persist per device, separately for each arrangement. With the split off, the active surface SHALL fill the usable area. The control SHALL NOT render on a viewport that is not roomy.

#### Scenario: A full-width terminal
- **WHEN** Terminal and Preview are showing on a 951 by 669 viewport and the user turns the split off
- **THEN** Terminal fills the usable area and gains columns
- **AND** the same session and output are shown

#### Scenario: The choice survives a reload
- **WHEN** the user turns the split off and reloads on the same device
- **THEN** the app boots with the split off

#### Scenario: The choice survives a fold
- **WHEN** the user turns the split off, folds the device, and unfolds it
- **THEN** the split is still off

#### Scenario: Portrait starts with one surface
- **WHEN** touch mode first runs on a 669 by 951 viewport with no stored choice
- **THEN** the active surface is shown alone and the split control is not pressed
- **AND** pressing it shows Preview in the top pane

#### Scenario: Rotation keeps each arrangement's choice
- **WHEN** the user has the split on side by side and off stacked, and rotates the device back and forth
- **THEN** landscape shows two panes and portrait shows one each time

#### Scenario: No control on a phone
- **WHEN** the tab bar renders on a viewport that is not roomy
- **THEN** it holds the four tabs and no split control

### Requirement: The divider can be moved
The two panes SHALL be separated by a divider the user can drag with a finger and move with the arrow keys when it has focus. Neither pane SHALL become smaller than 320 CSS px along the split axis. The divider SHALL snap to the centre line of the viewport when released near it. The chosen ratio SHALL persist per device, separately for each arrangement. By default the divider SHALL sit on the centre line of the viewport, not at half of the usable area.

#### Scenario: Giving Preview more room
- **WHEN** Files and Preview are side by side at 951 px wide and the user drags the divider left
- **THEN** Preview widens and Files narrows, down to 320 px and no further
- **AND** the ratio is restored after a reload

#### Scenario: Dragging while the keyboard has moved the page
- **WHEN** the keyboard has moved the visible area down the page in a stacked split and the user drags the divider
- **THEN** the divider stays under the finger and is left where it was released

#### Scenario: A docked player under a stacked split
- **WHEN** a video is docked above the tab bar in a stacked split and the user moves the divider down as far as it goes
- **THEN** the lower pane keeps 320 CSS px above the player
- **AND** with the player expanded so that less than two such panes are left and no fold reported, the panes share what is left, with the divider between them and above the player

#### Scenario: A docked player on a keyboard that shrinks the window
- **WHEN** a player is docked and the software keyboard opens on a platform where the window and the visible area shrink together
- **THEN** the dock sits on the keyboard with no padding for the screen's bottom safe edge, so the room it takes from a split is its controls' alone

#### Scenario: A divider with nowhere to go
- **WHEN** an expanded player leaves less than two panes of 320 CSS px in a stacked split with no fold reported
- **THEN** the divider sits between the two panes and reads as disabled
- **AND** a drag or a key on it changes nothing, so the divider returns to where the user left it when the player is made smaller

#### Scenario: A keyboard that leaves exactly two panes
- **WHEN** the keyboard leaves exactly 600 CSS px for a stacked split, 300 for each pane
- **THEN** the divider reads as disabled and a drag on it stores nothing, so the divider returns to where the user left it when the keyboard closes

#### Scenario: Chat's prompt rail beside the divider
- **WHEN** Chat shows beside Preview with its prompt rail and the user holds a finger on a dot
- **THEN** the dot answers and the divider does not move
- **AND** in a Chat pane 320 px wide the label starts inside the pane and a long prompt is cut at its end

#### Scenario: The terminal transcript over a split
- **WHEN** the terminal's transcript is open over a split
- **THEN** the divider is not a Tab stop and takes no keys until the transcript closes

#### Scenario: A second finger on the divider
- **WHEN** a finger is dragging the divider and a second finger is put down on it and lifted
- **THEN** the drag stays with the first finger
- **AND** the ratio stored is where the first finger lifts

#### Scenario: Snapping back to centre
- **WHEN** the user releases the divider within 16 px of the centre
- **THEN** the divider sits on the viewport's centre line

#### Scenario: Rotation uses the ratio for that arrangement
- **WHEN** the user has set different ratios side by side and stacked, and rotates the device
- **THEN** each arrangement uses its own stored ratio

### Requirement: The divider sits on the fold when the platform reports one
When the platform reports that the viewport spans two segments, each pane SHALL occupy one segment and the divider SHALL sit on the boundary between them, whatever ratio is stored. No control or text of either pane SHALL straddle that boundary. When the report ends, the stored ratio SHALL apply again. When the platform reports no segments, the stored ratio SHALL apply.

#### Scenario: Half-open like a laptop
- **WHEN** the device reports two vertically stacked segments while Chat and Preview are showing
- **THEN** Preview fills the top segment and Chat fills the bottom segment

#### Scenario: Half-open like a book
- **WHEN** the device reports two side-by-side segments while Files and Preview are showing
- **THEN** Files fills the left segment and Preview fills the right segment

#### Scenario: Typing over a reported fold
- **WHEN** the device reports two vertically stacked segments and the keyboard opens with at least 300 px left in each
- **THEN** the divider stays on the boundary between the segments

#### Scenario: A divider on a fold reads as disabled
- **WHEN** a reported fold holds the divider
- **THEN** assistive technology reads the divider as disabled
- **AND** it reads as movable again when the report ends

#### Scenario: A fold reported during a drag
- **WHEN** the platform reports a fold while a finger is dragging the divider
- **THEN** the drag ends with the divider on the fold
- **AND** lifting the finger stores nothing, so the ratio the user had applies when the report ends

#### Scenario: A rotation during a drag
- **WHEN** both arrangements are on and the device is turned while a finger is dragging the divider
- **THEN** the drag ends and lifting the finger stores no ratio for either arrangement

#### Scenario: A drag the platform cancels
- **WHEN** the platform cancels the pointer while a finger is dragging the divider
- **THEN** no ratio is stored and the divider returns to where it was before the drag

#### Scenario: Typing over a reported fold after the page moved
- **WHEN** the device reports two vertically stacked segments and the keyboard moves the visible area down the page, with at least 300 px of it on each side of the boundary
- **THEN** the divider stays on the boundary between the segments

#### Scenario: A tall player under a reported fold
- **WHEN** the platform reports a fold in a stacked split and a docked player leaves less than 320 CSS px between the fold and its top
- **THEN** the active surface has the room above the player to itself, and no pane crosses the fold
- **AND** when the player is made smaller, each pane is back in its segment

#### Scenario: A segment too narrow for a pane
- **WHEN** the platform reports two side-by-side segments and the usable area on one side of the fold is less than 320 CSS px wide
- **THEN** one surface shows, and no pane crosses the fold

#### Scenario: A segment too short for a pane
- **WHEN** the platform reports two vertically stacked segments, no keyboard is open, and less than 320 CSS px lie between the fold and the tab bar
- **THEN** one surface shows, and no pane crosses the fold

#### Scenario: Opened flat again
- **WHEN** the device stops reporting two segments
- **THEN** the panes return to the stored ratio

#### Scenario: A single surface across a fold
- **WHEN** the device reports two segments and only one surface is shown
- **THEN** that surface still fills the usable area

### Requirement: Text entry keeps the focused surface usable
While the software keyboard is open, the surface holding focus SHALL keep its input and send controls inside the visible area. In a side-by-side split both panes SHALL shrink to the visible height. In a stacked split, if the visible area cannot give each pane at least 300 CSS px of height, the pane without the focused field SHALL hide and the other SHALL take the visible area. When the keyboard dismisses, both panes SHALL return, Preview with the document and scroll position it had.

#### Scenario: Typing in a stacked split
- **WHEN** the user focuses the chat composer on a 669 by 951 viewport and the keyboard leaves 560 px visible
- **THEN** Chat takes the visible area with its composer and send button showing
- **AND** dismissing the keyboard brings Preview back in the top pane at its earlier scroll position

#### Scenario: Finding in Preview in a stacked split
- **WHEN** the find field in the Preview pane has focus on a 669 by 951 viewport and the keyboard leaves 450 px visible
- **THEN** Preview takes the visible area with the find field showing
- **AND** dismissing the keyboard brings the surface under it back

#### Scenario: Typing in a side-by-side split
- **WHEN** the user focuses the chat composer on a 951 by 669 viewport and the keyboard opens
- **THEN** Chat and Preview both remain, each as tall as the visible area

#### Scenario: Searching in Files beside Preview
- **WHEN** the project search field has focus in a side-by-side split and the keyboard moves the visible area down the page
- **THEN** the field stays inside the visible area
- **AND** the results end at the keyboard, where Preview's pane ends

#### Scenario: Searching in Files with no room for two panes
- **WHEN** the project search field has focus in a stacked split and the keyboard leaves less than 300 px a pane
- **THEN** Preview hides and Files keeps its field and its results inside the visible area

#### Scenario: Filtering the outline in a stacked split
- **WHEN** the outline's filter field has focus in a stacked split and the keyboard leaves less than 300 px a pane
- **THEN** Preview and the outline take the visible area with the field showing

#### Scenario: A long draft in a short Chat pane
- **WHEN** Chat is the lower pane of a stacked split at 320 px tall and the draft has 40 lines
- **THEN** the draft scrolls inside the input, and the transcript and the send button stay in the pane

#### Scenario: A keyboard that outlasts the field's focus
- **WHEN** the keyboard is open for Preview's find field in a side-by-side split and a press on the find bar's Next button takes focus from the field
- **THEN** both panes still end at the keyboard until the keyboard has gone

#### Scenario: A keyboard that shortens the window and outlasts the field's focus
- **WHEN** the platform shortens the window for the keyboard and a press on the find bar's Next button takes focus from the find field
- **THEN** the split stays as it was with both panes ending at the keyboard until the keyboard has gone

#### Scenario: A keyboard that shortens a window to a short screen's height
- **WHEN** a side-by-side split shows in a usable area 724 px wide and 714 px tall and the keyboard shortens the window to 475 px
- **THEN** the split stays side by side, judged with the tab bar the screen has at rest

#### Scenario: Focus on a slider while the keyboard is up for Preview
- **WHEN** the keyboard is open for Preview's find field in a stacked split with no room for two panes and focus moves to the player's position slider
- **THEN** Preview keeps the visible area until the keyboard has gone

#### Scenario: A search result picked while Preview is hidden
- **WHEN** the project search field has focus in a stacked split, the keyboard has hidden Preview, and the user picks a result
- **THEN** Preview shows on screen with the match in view

#### Scenario: A status column on Chat's side
- **WHEN** Chat is a pane 634 CSS px wide with a 112 px left inset inside it and the keyboard leaves 380 px of height
- **THEN** the send button sits under the input, inside the pane

#### Scenario: Chat's own chrome changes height in a short pane
- **WHEN** Chat is the lower pane of a stacked split with a long draft and a notice or the work dock changes height
- **THEN** the draft still scrolls inside the input, and the transcript and the send button stay in the pane

#### Scenario: A reply lands while Preview's find has the screen
- **WHEN** Chat is hidden under Preview for its find field and the agent finishes a reply
- **THEN** the reply counts as unseen until Chat shows again

#### Scenario: Escape in Preview's find beside the terminal
- **WHEN** Terminal is the active tab in a split and the user presses Escape in Preview's find field
- **THEN** the find bar closes and Terminal stays the active tab

#### Scenario: Escape after focus has left Preview's find beside the terminal
- **WHEN** Terminal is the active tab in a split, Preview's find bar is open, focus has moved to the divider, and the user presses Escape
- **THEN** the find bar closes and Terminal stays the active tab

#### Scenario: Escape with Preview's outline open beside the terminal
- **WHEN** Terminal is the active tab in a split, Preview's outline is open, focus has moved to the divider, and the user presses Escape
- **THEN** the outline closes and Terminal stays the active tab

#### Scenario: Typing in a narrow Chat pane
- **WHEN** Chat is 320 px wide beside Preview and the keyboard leaves 380 px visible
- **THEN** the send button stays inside Chat's pane

#### Scenario: The Plan usage readout in a short Chat pane
- **WHEN** Chat is at its smallest under Preview in a stacked split and the user opens the Plan usage readout from Chat's header with a report longer than the pane
- **THEN** the readout ends inside Chat's pane
- **AND** scrolling it to its end shows its last row

#### Scenario: Preview's own divider in a short pane
- **WHEN** Preview shows Source over Rendered in a pane 320 px tall, which leaves less than the 160 px each of them needs
- **THEN** dragging the divider between them moves nothing and stores no ratio
- **AND** with room again the divider moves and the reader's ratio is the one from before

#### Scenario: Slash commands in a short Chat pane
- **WHEN** Chat is at its smallest under Preview in a stacked split and the user types a slash with more commands than the list shows at once
- **THEN** the list opens above the composer inside Chat's pane
- **AND** scrolling it to its start shows the first command

#### Scenario: Terminal input
- **WHEN** the user types in the terminal in either arrangement
- **THEN** the prompt line stays above the keyboard

### Requirement: Entering and leaving a split keeps each surface's state
Showing a surface in a pane, showing it alone, and hiding it SHALL use the same surface instance. A change between those states, whether from the split control, a tab switch, rotation, a fold, or the keyboard, SHALL keep tree expansion and selection, the chat draft and conversation, the preview document and scroll position, the terminal session with accumulated output, and media playback. A terminal SHALL refit its columns and rows to its pane.

#### Scenario: A process keeps running across split changes
- **WHEN** a process is writing output in Terminal and the user turns the split off and on
- **THEN** the same session is attached throughout and no output is lost

#### Scenario: The terminal refits
- **WHEN** Terminal moves from a full-width surface to a half-width pane
- **THEN** its column count matches the pane's width

#### Scenario: A terminal hidden for Preview's find
- **WHEN** a program runs in Terminal in a stacked split and Preview takes the visible area for its find field
- **THEN** the program's terminal keeps its columns and rows until Terminal shows again
- **AND** when the keyboard closes and Terminal shows again, the program sees no other size on the way: not the rows the tab bar's room would add

#### Scenario: A terminal with a full scrollback hidden for Preview's find
- **WHEN** a terminal whose scrollback is full is hidden in a stacked split for Preview's find field, and the keyboard closes
- **THEN** Terminal shows again with every line it held

#### Scenario: A fold in the middle of a scroll
- **WHEN** Preview is still scrolling in its pane and the device is folded
- **THEN** Preview next shows the part of the document the scroll had reached, not where it began

#### Scenario: A scroll after the window widened
- **WHEN** a stacked split's window has become wider with nothing else of its layout changed, Preview is still scrolling in its pane, and the split is then left
- **THEN** Preview next shows the part of the document the scroll had reached, not where it was before the window widened

#### Scenario: Reading a diff
- **WHEN** the reader has scrolled a rendered diff in the Preview pane and Preview then moves to its own tab
- **THEN** Preview shows the diff line the reader was on

#### Scenario: Reading a tall diagram
- **WHEN** the reader has scrolled into a diagram taller than the pane and narrower than it, and Preview then moves to its own tab
- **THEN** Preview shows the same part of that diagram

#### Scenario: Reading under the find bar and the outline
- **WHEN** find has stepped down the document match by match in a Preview pane 320 px wide with the outline open over it, and Preview then moves to its own tab
- **THEN** Preview shows the section the last match is in

#### Scenario: A file saved again while it is read
- **WHEN** the document in the Preview pane is saved again, the reader does not scroll, and Preview then moves to its own tab
- **THEN** Preview shows the section the reader was on

#### Scenario: A playing video across a fold
- **WHEN** a video plays in the Preview pane, the device is folded, and it is unfolded again
- **THEN** the same video is still playing and its picture is back in the Preview pane

#### Scenario: A playing video across a switch to touch layout
- **WHEN** a video plays in desktop layout's Preview and a switch to touch layout lands on Chat beside Preview
- **THEN** the same video is still playing and its picture is in the Preview pane

#### Scenario: A playing video after the split is turned off
- **WHEN** a video plays in the Preview pane, the split is turned off beside Files, and the user goes to Preview's tab
- **THEN** the same video is still playing and its picture is in Preview, not in the dock

### Requirement: Preview keeps its functions inside a pane
In a split, Preview SHALL scroll inside its own pane and the other pane SHALL NOT move with it. Its header and actions, the view-mode chooser, find, the outline, heading anchors, the diff view, and diagram and image viewers SHALL work as they do when Preview is alone. The header and the metadata card SHALL lay out for the pane's width: 640 CSS px or narrower gets a phone's layout. A document update from Follow or a file event SHALL appear in the pane without changing the active tab.

#### Scenario: Reading while the agent works
- **WHEN** Chat and Preview are showing and the user scrolls the document
- **THEN** the chat transcript and composer stay where they are

#### Scenario: A narrow Preview pane
- **WHEN** Preview is in a pane 522 px wide on a 1268 px wide viewport
- **THEN** its header stacks the title above the actions as it does on a phone

#### Scenario: Find over the outline
- **WHEN** the outline is open over a Preview pane and the user opens find
- **THEN** the find field and its buttons show above the outline, whether the document is at its top or scrolled

#### Scenario: The find bar grows over the outline's sheet
- **WHEN** the outline's sheet is open under the find bar in a narrow Preview pane and the bar's count takes a row of its own, as "No results" does with the text twice its usual size
- **THEN** the sheet starts under the taller bar, and the bar's Close button takes its own press

#### Scenario: The outline's sheet under a top inset
- **WHEN** the outline's sheet opens in a Preview pane on a viewport with a top inset
- **THEN** its heading starts at the end of the inset, or at the sheet's own top where that is lower, as it is under an open find bar
- **AND** the sheet pads for the inset once, not on top of what its position already clears

#### Scenario: Find beside the outline's rail
- **WHEN** the outline shows as a rail beside the document in a Preview pane and the user opens find
- **THEN** the find bar's Previous, Next and Close buttons are not covered by the rail

#### Scenario: Find scrolled back under the header beside the outline's rail
- **WHEN** find is opened with the document scrolled beside the outline's rail and the document is scrolled back to its top
- **THEN** the rail moves down with the find bar and covers none of its buttons

#### Scenario: Find in a pane with large text
- **WHEN** Preview's find bar is open in a pane 416 px wide and the text is twice its usual size
- **THEN** the bar wraps and its field, its count and its buttons are all inside the pane

#### Scenario: Find in a narrow pane under the status cluster
- **WHEN** Preview's find bar is open in a pane 320 px wide under the status cluster, at the usual text size or twice it
- **THEN** the bar is below the cluster with the pane's width, and its field, its count and its buttons are all inside the pane

#### Scenario: The Files filter in a pane with large text
- **WHEN** Files is in a pane 320 px wide and the text is twice its usual size
- **THEN** the All, Recent and Changed modes wrap and each is inside the pane, where a tap reaches it

#### Scenario: The terminal's session sheet beside Preview
- **WHEN** the terminal's session sheet is open beside Preview and the user presses a control in Preview, or moves focus to the divider
- **THEN** the sheet closes, the control acts, and focus stays where the user put it

#### Scenario: Outline navigation
- **WHEN** the user picks a heading from the outline in a split
- **THEN** the Preview pane scrolls to that heading

#### Scenario: Follow updates the pane
- **WHEN** Follow is on, Chat is active with Preview beside it, and the agent writes a file
- **THEN** the Preview pane shows that file
- **AND** Chat stays the active tab
