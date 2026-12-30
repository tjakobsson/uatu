## MODIFIED Requirements

### Requirement: Narrow viewports stack the preview toolbar below the heading

Unless the document supplies the title in compact touch mode, a narrow preview header SHALL stack its heading above its controls. Wider, the title SHALL share a row with the toolbar, above the path, facts and view options. A short touch screen SHALL have one row where the view has no options. Controls MUST stay visible and tappable without crushing the title or overflowing horizontally, while the header stays pinned and opaque.

#### Scenario: The rendered document already names itself
- **WHEN** a touch display with a side rail or status corner shows Rendered alone and the first top-level H1 matches the title
- **THEN** the document keeps that heading and its outline entry, and the pinned header shows the filename instead of repeating the heading
- **AND** the path shares a row with the actions where they fit, with the file facts below
- **WHEN** the heading differs or the reader switches to Source
- **THEN** the header shows the title again

#### Scenario: Stack at a width-based breakpoint without losing controls
- **WHEN** the header shows a title below the breakpoint chosen so portrait phones stack but landscape phones do not, regardless of pointer type
- **THEN** the heading appears first in a column, followed by the view chooser and the view options, on one row while they fit it
- **AND** the document's actions stand at the end of the title's row, or follow the chooser in the narrowest header of desktop mode
- **AND** every control MUST stay visible and tappable, the toolbar MUST NOT crush or clip the title, and the header MUST NOT overflow horizontally

#### Scenario: Preserve header treatment while changing row layout
- **WHEN** the available width changes the preview-header layout
- **THEN** the header stays pinned and opaque in both layouts

#### Scenario: Portrait phone shows title and controls on separate rows
- **WHEN** the preview header shows a title at a portrait-phone width with a document active
- **THEN** the title shares its row with the View menu's button, and the document's actions and view options share the row below the path and the facts
- **AND** all applicable controls are visible and tappable, the views and Wrap in the View menu
- **AND** no horizontal page scroll is introduced

#### Scenario: Landscape phone and desktop keep the single-row header
- **WHEN** the preview header shows a title and renders wider than the breakpoint
- **THEN** the title and the toolbar share one row, and the path and type, with the facts on a line under them, take one row below, beside the view options where the view has any

#### Scenario: A short, wide touch screen
- **WHEN** Rendered shows a document on a folded iPhone Duo or a phone in landscape
- **THEN** the path and the facts that fit stand beside the toolbar, below the title if present, and the header has the same height and place whether the document is scrolled or not
- **WHEN** a view with options, such as Source with Wrap, or a reload notice is shown
- **THEN** these take a second row and the view chooser and actions stay where they are

#### Scenario: Preview squeezed by a neighbour
- **WHEN** the sidebar, Chat or a right-docked terminal leaves a header showing a title narrow in a wide window
- **THEN** the title has its row to itself but for the document's actions, and nothing in the header overlaps

#### Scenario: Both beside Chat in a small window
- **WHEN** Both is shown in an 800 × 700 window with Chat open
- **THEN** the view chooser, Wrap and the button for the other pane share one row, and the header is lower than 135 px

#### Scenario: Split layouts
- **WHEN** Stacked or Side by side is shown in a narrow preview
- **THEN** every header control is inside the preview, as with one view

#### Scenario: Compact heading
- **WHEN** the header is stacked
- **THEN** the path stays on one line, its folders shortening before the file's name and never breaking inside a word
- **AND** the short SHA is hidden and the facts stay on one line

#### Scenario: A nested path
- **WHEN** the row has no room for a nested path and the file's type
- **THEN** the type is left out before a folder of the path is shortened, and the facts on their own line are unaffected

### Requirement: Touch devices can adjust the preview text size
In touch mode and on coarse-pointer devices the preview action bar SHALL provide a text-size control (`Aa`) that opens decrease and increase steps with the current size between them, and stays open while they are used. The size SHALL be a button that returns to 100%. They SHALL scale the document only, by a bounded scale (roughly 85% to 150%) with reflow, not a zoom. The step SHALL persist per device. A diff SHALL follow the scale. Desktop mode with a fine pointer SHALL NOT show it.

#### Scenario: Larger reading text on a phone
- **WHEN** a user on a coarse-pointer device opens the text-size control and taps increase twice
- **THEN** the document body text renders two steps larger with lines re-wrapped to the viewport
- **AND** the preview header and sidebar chrome are unchanged

#### Scenario: Back to the usual size
- **WHEN** the size reads 120% and the reader taps it
- **THEN** the document and the reading return to 100%

#### Scenario: Leaving the steps
- **WHEN** the steps are open and the reader taps elsewhere or presses Escape
- **THEN** they close

#### Scenario: Smaller text in a diff
- **WHEN** the reader taps the decrease-text-size control while Diff is shown
- **THEN** the diff's code, its line numbers and its rows get smaller

#### Scenario: Step persists across documents and reloads
- **WHEN** the user picks another document and later reloads the page
- **THEN** the preview renders at the previously chosen text-size step

#### Scenario: Bounds are enforced
- **WHEN** the user reaches the maximum step and taps increase again
- **THEN** the size does not change and the control communicates it is at its limit

#### Scenario: Desktop action bar is unchanged
- **WHEN** the action bar renders in desktop mode on a fine-pointer device
- **THEN** no text-size controls are shown

## ADDED Requirements

### Requirement: Actions keep their places across views

Copy-source SHALL be offered in every view of a document. The outline toggle SHALL keep its place there too, disabled with the reason as its description where there is nothing to list: in Source and Diff, and for a document without headings. Both SHALL be hidden when no document is shown. A toolbar too short for everything in touch mode SHALL leave out a disabled outline toggle.

#### Scenario: Source and Diff
- **WHEN** the user switches to Source view or Diff view
- **THEN** copy-source stays available, in the same place
- **AND** the outline toggle is shown disabled, in the same place, and says that the outline needs the rendered view

#### Scenario: Outline toggle without headings
- **WHEN** a rendered document has no headings
- **THEN** the outline toggle is disabled while copy-source remains available

#### Scenario: Source on a phone
- **WHEN** Source is shown on a phone
- **THEN** Copy and the text-size control are at the end of the row below the path and the facts, and Wrap is in the View menu

#### Scenario: No document
- **WHEN** a commit view or the empty state is shown
- **THEN** neither button is shown

### Requirement: Copy-source shows and tells its result
After the preview header's Copy, its button SHALL show a check mark, or a cross where the copy failed, for about 1.5 seconds, and a status region SHALL say it. The result MUST NOT be a change of colour alone. A code block's Copy SHALL be said there too.

#### Scenario: Copied
- **WHEN** the reader presses Copy in the preview header
- **THEN** the button shows a check mark and `Copied to clipboard` is announced
- **AND** the button then shows its usual drawing again

### Requirement: Preview controls are large enough to hit
In touch mode every control in the preview header, the view options included, SHALL take a tap across at least 44 × 44 points of its own, not shared with a neighbour; where the page rests below scale 1, as on an iPhone Duo, at least 36 points of height SHALL do. Its text and the header's SHALL be at least 11 points. In desktop mode each control SHALL be at least 24 px in both directions.

#### Scenario: Phone toolbar
- **WHEN** a Markdown document is shown on a 390 px wide phone
- **THEN** a tap 21 px from a control's centre, in any direction, reaches that control
- **AND** the change arrows and the document's actions fit on one row in Diff, all drawn equally high and on one line

#### Scenario: iPhone Duo
- **WHEN** a document is shown in any view on any of the iPhone Duo's displays
- **THEN** each control takes a tap across at least 44 × 36 points of its own, inside the page, and none covers another

#### Scenario: Controls in the document
- **WHEN** a document with metadata and a code block is shown on a phone
- **THEN** the metadata card's heading and the code block's Copy button each take a tap across 44 points in both directions

### Requirement: Opening a neighbour does not make the preview header flicker
When Chat, the sidebar or the terminal opens, closes or changes its dock, the preview header SHALL be laid out for its new width in the first frame painted with it. Where the title and the toolbar still fit beside each other, the header SHALL keep its height.

#### Scenario: Chat opens in a 1440 px window
- **WHEN** the reader opens or closes Chat beside a document
- **THEN** the header and the top of the document stay at the same height
- **AND** no frame shows the header in the arrangement of the previous width

## REMOVED Requirements

### Requirement: Action bar is gated to applicable views and documents

**Reason**: Copy and Outline came and went with the view, so the controls moved under the pointer.

**Migration**: `Actions keep their places across views` replaces it.
