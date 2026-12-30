## MODIFIED Requirements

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
- **WHEN** Preview's Both is stacked in a pane 320 px tall, which leaves less than the 160 px each of them needs
- **THEN** one of them shows, with a button for the other and no divider, and no ratio is stored
- **AND** with room again both show, with the reader's ratio from before

#### Scenario: Slash commands in a short Chat pane
- **WHEN** Chat is at its smallest under Preview in a stacked split and the user types a slash with more commands than the list shows at once
- **THEN** the list opens above the composer inside Chat's pane
- **AND** scrolling it to its start shows the first command

#### Scenario: Terminal input
- **WHEN** the user types in the terminal in either arrangement
- **THEN** the prompt line stays above the keyboard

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

#### Scenario: The control on the Preview tab
- **WHEN** Preview is the active tab, alone on a roomy viewport, and the user taps the control
- **THEN** the last other tab used, Chat at first, opens beside Preview at once and the control is pressed
- **WHEN** the user taps it again
- **THEN** the split goes and that other tab fills the usable area

#### Scenario: What the control says
- **WHEN** the control is shown, on any tab and in either state
- **THEN** its label reads `Split`, its accessible name starts with `Split` and names the two surfaces, where they show, like `Split: Chat left, Preview right`, or `Split: Preview above Chat` where the panes stack, and it is pressed exactly while two panes show

## ADDED Requirements

### Requirement: Chat keeps a readable transcript under Preview

In a stacked split the divider SHALL stop where Chat, as the lower pane, still has the height at which its transcript is useful, as long as Preview keeps its own minimum. While no keyboard is up, the message field SHALL stop growing before the transcript is shorter than 96px.

#### Scenario: The divider is dragged down on a tablet
- **WHEN** Chat is under Preview on an 820 by 1180 viewport and the divider is dragged as low as it goes
- **THEN** Chat is 420px high, and on a page that rests at scale 0.75 500px
- **AND** with a draft of four lines the transcript is still at least 96px high

### Requirement: The tab bar marks both surfaces of a split
While two panes show, the tab bar or rail SHALL use the same accent for both surfaces: the active tab as the selected one, filled, and Preview's with an outline and a description that says what it shows with. Only the active tab SHALL be `aria-selected`.

#### Scenario: Chat beside Preview
- **WHEN** Chat is active with Preview beside or above it
- **THEN** the Chat tab is filled and selected, and the Preview tab is outlined and described as `Shown with Chat`
- **WHEN** the split is turned off
- **THEN** only the active tab is marked

### Requirement: A movable divider has a visible grip
The movable divider SHALL show a centred grip with at least 3:1 contrast against both panes, without widening the 28 CSS px drag target.

#### Scenario: The split turns with the display
- **WHEN** the unfolded display shows two panes in either theme
- **THEN** the grip is horizontal between stacked panes and vertical between side-by-side panes
- **AND** dragging the grip moves the divider

### Requirement: Dragging the divider stays light
While the split's divider is dragged, the panes SHALL follow it at most once per frame, without restyling the rest of the page. A terminal in the split SHALL keep its grid and be fitted once, when the drag ends or is cancelled.

#### Scenario: Terminal beside a diff
- **WHEN** the user drags the divider in many steps with Terminal and a diff showing
- **THEN** both panes follow the pointer, the terminal's columns stay as they were and its program is sent no resize
- **AND** on release the terminal is fitted to its new width once
