## ADDED Requirements

### Requirement: Opening and closing the outline keeps the reading position
The block at the top of the visible document SHALL stay where it is when the outline opens or closes, although the document reflows. Closing the rail during a jump SHALL finish the jump. Returning the focus to the toggle MUST NOT scroll the document.

#### Scenario: Close after a jump
- **WHEN** the reader selects a heading in the rail and closes the outline
- **THEN** that heading is still at the top of the visible document

#### Scenario: Open while reading
- **WHEN** the reader opens the outline part-way down a document
- **THEN** the text they were reading stays in place

### Requirement: The outline follows the Preview in reading order
The outline panel SHALL come directly after the Preview in the document's order, before Chat and the terminal, and its toggle SHALL name it as the element it controls. Closing it without a choice while it holds the focus SHALL return the focus to the toggle.

#### Scenario: Tab leaves the outline
- **WHEN** the focus is on the outline's last entry and the reader presses Tab
- **THEN** the focus moves to what follows the Preview, such as Chat

#### Scenario: Escape
- **WHEN** the focus is in the outline and the reader presses Escape
- **THEN** the outline closes and its toggle has the focus

### Requirement: Reading goes on from a place the reader went to
Choosing an outline entry, or following a link to a place in the shown document, SHALL move the focus to that heading or block, without a second scroll, in every presentation. The next Tab SHALL go to the first control after it. It MUST NOT become a tab stop of its own.

#### Scenario: A heading from the keyboard
- **WHEN** the reader opens the outline, types part of a heading and presses Enter
- **THEN** the heading has the focus and is in view, whether the outline stays open or closes
- **WHEN** they press Tab
- **THEN** the focus is on the first link or control below that heading, and the document stays there

#### Scenario: Closing the outline afterwards
- **WHEN** the outline is docked, the focus is in the document after a choice and the reader presses Escape
- **THEN** the outline closes and the focus stays in the document

## MODIFIED Requirements

### Requirement: Outline presentation follows the available width
The preview area, not the UI mode, SHALL choose the outline's presentation: the docked rail where readable text fits beside it, else a popover over the document's corner in at least 520 by 400 px, else a sheet over the preview. When a smaller area or another view would put an open outline over more of the document, it SHALL close into its button, and SHALL return with its filter once there is room again. Only the reader's opening it SHALL show popover or sheet.

#### Scenario: Layout changes re-evaluate an open outline's presentation
- **WHEN** the area changes, such as by a window resize, a device rotation, a UI-mode switch, the terminal, the sidebar or Chat
- **THEN** the resolution SHALL be re-evaluated
- **AND** an open panel with room for more SHALL adopt the presentation the new area calls for

#### Scenario: Phone-width preview renders the sheet
- **WHEN** the user opens the outline in a preview area with room for neither the rail nor the popover
- **THEN** the outline renders as a fullscreen sheet
- **AND** the document's text column keeps its full width

#### Scenario: Tablet-width preview keeps the rail
- **WHEN** the user opens the outline on a viewport whose preview area can host the rail beside a readable text column
- **THEN** the outline renders as the docked rail with its reserved gutter

#### Scenario: A middling preview has the popover
- **WHEN** the reader opens the outline beside Chat in a 1440 px window, where the preview is about 660 px wide
- **THEN** it lies over the text's right side, as wide as a new rail and without a resize handle
- **AND** the preview's header stays in view and the document keeps its width

#### Scenario: Chat opens beside a docked outline
- **WHEN** the outline is docked and opening Chat leaves no room for the rail
- **THEN** the outline closes into its button, and neither the header nor the document is covered
- **WHEN** Chat is closed again
- **THEN** the outline is docked as before and does not take the focus

#### Scenario: Both leaves no room
- **WHEN** a docked outline is open and the reader chooses Both, or Side by side in it, where they have chosen columns although narrow
- **THEN** the outline closes into its button and neither pane is covered
- **WHEN** they choose Rendered or Stacked
- **THEN** the outline is docked again with the filter it had, and does not take the focus

#### Scenario: A view without headings
- **WHEN** a docked outline is open and the reader chooses Source or Diff, and then Rendered again
- **THEN** the outline is docked as before

#### Scenario: Opened from its button meanwhile
- **WHEN** the reader opens the outline from its button where it had closed for want of room
- **THEN** it lies over the text with the filter it had

#### Scenario: Rotation crosses the threshold with the outline open
- **WHEN** a docked outline is open and the device is rotated to a preview area without room for it
- **THEN** it closes into its button, and rotating back brings it back

#### Scenario: Closed by the reader
- **WHEN** the reader closes the outline, or opens it themselves in the smaller area and closes it there
- **THEN** no later change of the area opens it

#### Scenario: The keyboard comes up
- **WHEN** a finger opens the outline's filter and the software keyboard makes the preview less high
- **THEN** the outline stays open

#### Scenario: Resolution is independent of UI mode
- **WHEN** the same preview width is reached in touch mode and in desktop mode
- **THEN** the outline resolves to the same presentation in both

### Requirement: Outline is a non-modal panel
The outline SHALL NOT trap focus in any presentation. As the rail or the popover it SHALL be non-modal, so the user can continue reading and interacting with the document while it is open. The sheet covers the preview by design and is therefore modal over the document, but SHALL always offer a reachable dismissal.

#### Scenario: Opening the outline
- **WHEN** the user activates the outline toggle
- **THEN** the outline panel appears in whichever presentation the available area resolves to
- **AND** focus is not trapped inside it

#### Scenario: Opening the rail
- **WHEN** the user activates the outline toggle and the rail or the popover is resolved
- **THEN** the outline appears
- **AND** the document content remains scrollable and clickable

#### Scenario: Opening the sheet
- **WHEN** the user activates the outline toggle and the sheet presentation is resolved
- **THEN** the outline sheet appears over the preview
- **AND** focus is not trapped inside it

#### Scenario: Closing the outline
- **WHEN** the user activates the close control or presses Escape while the outline is open
- **THEN** the outline panel is dismissed

#### Scenario: A dismissal is always reachable
- **WHEN** the outline is open in any presentation and the user has scrolled the document to any position
- **THEN** a dismissal control is visible and activatable without first scrolling the document

#### Scenario: Closed by default
- **WHEN** a document is first loaded
- **THEN** the outline panel is closed and does not cover the content

### Requirement: Sheet presentation dismisses on selection and on document change
The sheet and the popover SHALL dismiss themselves when the user selects a heading, by pointer or keyboard, and when the previewed document changes or shows in two panes instead of one or the reverse, because they cover the document they navigate. The rail presentation SHALL stay open across both.

#### Scenario: Selecting a heading closes the sheet
- **WHEN** the user selects a heading entry while the sheet or the popover is showing
- **THEN** the document scrolls to that heading
- **AND** the outline is dismissed so the heading is visible

#### Scenario: Opening another document closes the sheet
- **WHEN** the previewed document changes while the sheet or the popover is showing
- **THEN** it is dismissed rather than left covering the new document

#### Scenario: The rail stays open across a document change
- **WHEN** the previewed document changes while the rail is showing
- **THEN** the rail stays open and is rebuilt for the new document

### Requirement: Opening the outline does not summon the software keyboard

The outline SHALL NOT move focus into its filter input on coarse-pointer
devices, so that opening it does not raise the software keyboard over the
heading list. The filter SHALL remain reachable by direct activation, and
focus-on-open SHALL be retained for fine-pointer devices. Only the reader's
opening it moves the focus: a file that opens while the outline is open MUST NOT.

#### Scenario: Opening on a touch device leaves the filter unfocused
- **WHEN** the user opens the outline on a coarse-pointer device
- **THEN** the filter input is not focused
- **AND** the full heading list is visible

#### Scenario: Tapping the filter still focuses it
- **WHEN** the user activates the filter input on a coarse-pointer device
- **THEN** the input takes focus and filtering behaves as specified

#### Scenario: Fine-pointer devices keep focus-on-open
- **WHEN** the user opens the outline on a fine-pointer device
- **THEN** the filter input takes focus as it does today

#### Scenario: Another file opens
- **WHEN** the outline is open and the reader opens another file from the tree
- **THEN** the outline lists that file's headings and the focus stays in the tree

### Requirement: Outline enumerates rendered document headings

The system SHALL build the outline by enumerating the heading elements
(`h1` through `h6`) in the rendered preview DOM, capturing each heading's level,
text, and element reference. This SHALL work identically for Markdown and
AsciiDoc documents without renderer-specific logic.

#### Scenario: Markdown document with headings
- **WHEN** a Markdown document containing multiple heading levels is rendered
- **THEN** the outline lists one entry per heading in document order
- **AND** each entry is indented according to its heading level

#### Scenario: AsciiDoc document with headings
- **WHEN** an AsciiDoc document containing multiple heading levels is rendered
- **THEN** the outline lists one entry per heading in document order using the
  same enumeration path as Markdown

#### Scenario: Document with no headings
- **WHEN** a rendered document contains no heading elements
- **THEN** the outline is not available and its toggle is disabled

### Requirement: Outline is docked beside the content

As a rail the outline SHALL be docked at the right of the preview, as tall as its headings need and no taller than the visible preview. The document SHALL reflow beside it; closing it SHALL release that space. Beside columns the reader chose although narrow there is no room for the rail. Over two stacked panes it SHALL stand beside Source alone, no lower than it, while Source is at least 200 px high. Popover and sheet SHALL reserve no space and SHALL NOT reflow it.

#### Scenario: Docking reflows the document
- **WHEN** the outline is open in the rail presentation
- **THEN** the document reflows so its content is not covered by the panel

#### Scenario: Closing releases reserved space
- **WHEN** the user closes the outline in the rail presentation
- **THEN** the document returns to full width

#### Scenario: The sheet reserves no space
- **WHEN** the outline is open in the sheet presentation
- **THEN** the document reserves no gutter and its text column is unchanged
  from when the outline was closed

#### Scenario: Crossing the threshold releases the gutter
- **WHEN** an open rail no longer fits because the available width shrank
- **THEN** it closes, the reserved gutter is released and the document has the full width

#### Scenario: Two columns too narrow to give up room
- **WHEN** the reader chose Side by side where columns are narrow, and opens the outline in a 1080 px wide preview
- **THEN** both panes keep their width, and the outline is a popover over Rendered with its close control in view
- **WHEN** they choose an entry, press Escape or open another document
- **THEN** the outline closes

#### Scenario: Stacked panes
- **WHEN** Both is stacked and the reader opens the outline as a rail
- **THEN** Source makes room for it and Rendered keeps the whole width below it

#### Scenario: A short outline
- **WHEN** the rail lists three headings in a tall window
- **THEN** the panel ends just below the third one
- **WHEN** it lists more headings than fit
- **THEN** it ends at the bottom of the visible preview and its list scrolls

### Requirement: Outline supports filtering headings

The outline SHALL provide a text input that filters the visible heading entries
by substring match. Filtering SHALL affect only which entries are visible and
SHALL NOT change which heading is tracked as active. Enter in the input SHALL
open the first match. The outline SHALL open with an empty filter, except where it had closed for want of room.

#### Scenario: Filtering the outline
- **WHEN** the user types text into the outline filter
- **THEN** only entries whose text matches are shown

#### Scenario: Filter does not disturb active tracking
- **WHEN** a filter hides the currently active heading's entry
- **THEN** active-heading tracking continues against the real document position

#### Scenario: Enter opens the first match
- **WHEN** the filter leaves one entry or more and the user presses Enter
- **THEN** the document scrolls to the first one's heading as if the entry had been clicked

#### Scenario: Enter with nothing typed
- **WHEN** the filter is empty and the user presses Enter
- **THEN** nothing happens

#### Scenario: Opened again
- **WHEN** the reader closes the outline with text in its filter and opens it again
- **THEN** the filter is empty and every heading is listed

### Requirement: Outline navigation jumps to the heading

The system SHALL scroll the corresponding heading into view when the user
selects an outline entry, working even when heading IDs are missing or
duplicated by falling back to the captured element reference. The jump SHALL act
on the effective scroll container for the current layout and UI mode, and the
heading SHALL land clear of the sticky preview header in every layout and UI
mode, including touch mode, where the page scrolls rather than the preview
shell.

#### Scenario: Jump to a section
- **WHEN** the user selects an outline entry
- **THEN** the corresponding heading is scrolled into view in the preview

#### Scenario: Heading without a usable ID
- **WHEN** the user selects an entry whose heading has a missing or duplicated
  ID
- **THEN** navigation still scrolls to the correct heading element

#### Scenario: Jump lands below the sticky header in touch mode
- **WHEN** the user taps an outline entry in touch mode
- **THEN** the heading is scrolled into view and is fully visible below the
  sticky preview header rather than hidden underneath it

### Requirement: Outline highlights the active heading on scroll

The outline SHALL highlight the entry for the heading scrolled into view, follow the reader's scrolling, and mark that entry alone with `aria-current="location"`. The tracking SHALL observe the scroll container that is active for the current layout and UI mode, through the event target that emits its scroll events (the document, for the viewport scroller), and SHALL be rebuilt when the document remounts, the layout changes, or the UI mode changes.

#### Scenario: Active heading updates while scrolling (single layout)
- **WHEN** the user scrolls the preview in single layout
- **THEN** the outline entry for the heading currently in view is highlighted
  and updates as scrolling continues

#### Scenario: Active heading updates while scrolling in touch mode
- **WHEN** the user scrolls a document in touch mode with the outline open
- **THEN** the outline entry for the heading currently in view is highlighted
  and updates as scrolling continues

#### Scenario: Active heading tracking survives a layout change
- **WHEN** the user switches between single and split layout with the outline
  open
- **THEN** active-heading highlighting continues to work against the newly
  active scroll container

#### Scenario: Active heading tracking survives a UI-mode switch
- **WHEN** the user switches between touch and desktop mode with the outline
  open
- **THEN** active-heading highlighting continues to work against the newly
  active scroll container

#### Scenario: Active heading tracking survives a document remount
- **WHEN** the rendered document is replaced (e.g. a watched file changes)
- **THEN** the outline is rebuilt from the new content and active-heading
  highlighting continues to work

#### Scenario: A screen reader finds the current section
- **WHEN** the reader scrolls or jumps from one section to another with the outline open
- **THEN** exactly one entry has `aria-current="location"`, the one for the section in view
