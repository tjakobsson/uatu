## MODIFIED Requirements

### Requirement: Layout preference is global and persisted

The **single**/**side-by-side**/**stacked** choice SHALL be one global preference, not per-document. It MUST persist to `localStorage` under a key distinct from Source/Rendered and default to **single** on first visit. Choosing Both SHALL show the arrangement last chosen; Rendered, Source or Diff SHALL replace it with that view alone. Each choice MUST apply at once, and to later documents and reloads.

#### Scenario: Layout choice is saved independently of view mode
- **WHEN** a user activates a layout-chooser segment
- **THEN** the layout MUST be persisted under a `localStorage` key distinct from Source/Rendered, without becoming a per-document choice

#### Scenario: First visit defaults to single layout
- **WHEN** the user opens UatuCode for the first time on a fresh `localStorage`
- **AND** opens a Markdown document
- **THEN** the document is shown in the single layout
- **AND** the view chooser indicates Rendered is active

#### Scenario: Layout preference persists across reload
- **WHEN** the user activates side-by-side layout
- **AND** reloads the page
- **THEN** the active document is shown in side-by-side layout
- **AND** the layout chooser indicates side-by-side is active

#### Scenario: Layout preference applies across documents
- **WHEN** the user activates stacked layout while document A is open
- **AND** then opens document B (Markdown or AsciiDoc) via the Files pane
- **THEN** document B is shown in stacked layout

#### Scenario: Both returns to the arrangement last chosen
- **WHEN** the reader stacks both views, chooses Rendered and later chooses Both
- **THEN** the views are stacked again

### Requirement: Split layouts render Source and Rendered together with a draggable resizer

Side-by-side and stacked layouts SHALL render the active document's Source and Rendered views together, in adjacent panes with a draggable resizer between them, except in a preview too short for two (`A short preview shows one pane of Both`). Each pane SHALL scroll by itself; `Both panes stay on the same section` says when one takes the other along.

#### Scenario: A split is oriented and resized
- **WHEN** side-by-side is active
- **THEN** Source is left and Rendered right, with a vertical resizer adjusting horizontal allocation

#### Scenario: A stacked split is oriented and resized
- **WHEN** stacked is active
- **THEN** Source is above Rendered with a horizontal resizer adjusting vertical allocation

#### Scenario: Either split orientation enforces a minimum pane size
- **WHEN** a pane is dragged in either split orientation
- **THEN** each pane MUST retain a minimum size no smaller than 160 CSS pixels along the split axis during drag

#### Scenario: Split panes render their respective representations
- **WHEN** a split layout renders the active document
- **THEN** Source MUST follow single Source rendering rules: raw text in `<pre><code>`, line-number gutter, and the same distinguishing class on the whole-file `<pre>`
- **AND** Rendered MUST follow single Rendered rendering rules

#### Scenario: Side-by-side renders source on the left and rendered on the right
- **WHEN** a user is viewing a Markdown document
- **AND** activates the side-by-side layout
- **THEN** the preview body shows two panes: Source on the left, Rendered on the right
- **AND** a vertical resizer is rendered between them

#### Scenario: Stacked panes are named
- **WHEN** both panes are shown stacked, by choice or for want of room
- **THEN** a line above each says **Source** and **Rendered**, and Rendered's is the divider

#### Scenario: Stacked renders source above rendered
- **WHEN** a user is viewing a Markdown document
- **AND** activates the stacked layout
- **THEN** the preview body shows two panes: Source on top, Rendered below
- **AND** a horizontal resizer is rendered between them

#### Scenario: Dragging the resizer reallocates space between panes
- **WHEN** the layout is side-by-side
- **AND** the user drags the resizer to the right
- **THEN** the Source pane grows wider
- **AND** the Rendered pane shrinks by the same amount
- **AND** neither pane shrinks below its minimum size

#### Scenario: Panes scroll independently in split layouts
- **WHEN** the layout is side-by-side or stacked with link scrolling off
- **AND** the user scrolls one of the two panes
- **THEN** the other pane's scroll position is unchanged

#### Scenario: Source pane in split applies the same rendering as single Source view
- **WHEN** the layout is side-by-side or stacked for a Markdown or AsciiDoc document
- **THEN** the Source pane contains a `<pre><code>` block with the file's raw text and a line-number gutter
- **AND** the whole-file `<pre>` carries the same distinguishing class used in single Source view

### Requirement: Activating the layout chooser does not change the active document or navigation

Activating a layout segment MUST NOT change selected document, push history, alter Pin/Follow, switch Mode, or change Source/Rendered preference. It SHOULD apply without a full document reload and MUST NOT flash "Document unavailable" or an empty preview when representations are already in the in-memory document view cache. Missing representations SHALL follow the fetch rule below.

#### Scenario: A layout change requires an uncached representation
- **WHEN** only Source or Rendered is cached and the new layout requires the other
- **THEN** the missing representation MAY be fetched through the existing document API
- **AND** previously rendered content MUST remain visible during the fetch, without an empty-state flash

#### Scenario: Active path stays the same after layout change
- **WHEN** a user is viewing document A in single layout
- **AND** activates side-by-side layout
- **THEN** the preview-path label still shows document A's path
- **AND** the Files-pane selection still highlights document A

#### Scenario: Layout change does not flash an empty state
- **WHEN** a user activates side-by-side or stacked layout on a document whose Source and Rendered representations are both cached
- **THEN** the preview body updates to the split representation directly
- **AND** the preview does not show "Document unavailable" or any equivalent empty state during the transition

#### Scenario: Layout change preserves the Source / Rendered preference
- **WHEN** the Source / Rendered preference is Rendered
- **AND** the user shows Both and switches between Side by side and Stacked
- **THEN** the preference is still Rendered, as a code file and a later visit show

### Requirement: Side-by-side auto-stacks at narrow widths without overwriting preference

If the stored layout is **side-by-side** but each pane would be narrower than about 25 times the root text size (22 in a window less than 40 high), the system SHALL render **stacked** without changing the stored preference, unless the reader chose Side by side in such a preview. The width SHALL be what the panes really get, without the preview's margins and an open outline's rail. With room again, it SHALL restore side-by-side without user action.

#### Scenario: Available width determines automatic fallback
- **WHEN** side-by-side cannot fit two readable panes
- **THEN** they SHALL be stacked, and the fallback MUST NOT overwrite the stored layout preference
- **AND** the fallback threshold SHALL be no smaller than `2 × minPaneSize` plus resizer width

#### Scenario: Auto-stack engages at narrow widths
- **WHEN** the layout preference is side-by-side
- **AND** the preview body width drops below the side-by-side threshold (for example because the sidebar is opened, the window is resized, or the terminal is docked side)
- **THEN** the preview body renders in stacked layout
- **AND** the stored layout preference remains side-by-side

#### Scenario: Auto-stack releases when width grows back
- **WHEN** the layout is auto-stacked because of narrow width
- **AND** the preview body width grows above the side-by-side threshold
- **THEN** the preview body renders in side-by-side layout without user action

#### Scenario: Auto-stack does not engage when preference is stacked or single
- **WHEN** the layout preference is stacked or single
- **THEN** the auto-stack fallback has no effect regardless of preview body width

#### Scenario: The outline takes the room
- **WHEN** side-by-side is shown in a 950 px wide preview and the reader opens the outline
- **THEN** the panes are stacked
- **WHEN** the reader closes the outline
- **THEN** the panes are side by side again

#### Scenario: The reader chooses side by side all the same
- **WHEN** the panes are stacked for want of room and the reader chooses Side by side
- **THEN** they are side by side, also after a reload and in other previews that narrow, until the reader chooses Stacked in one
- **AND** a preview too narrow for the layout chooser stacks them all the same

#### Scenario: Both is not a choice of columns
- **WHEN** the reader opens Both in a preview without room for two readable panes
- **THEN** it has the arrangement last chosen for such a preview, stacked if none was, and that choice is unchanged

#### Scenario: Two columns still fit beside the outline
- **WHEN** side-by-side is shown in a 1300 px wide preview and the reader opens the outline
- **THEN** the panes stay side by side beside it, each at least 25 times the root text size wide

### Requirement: View-mode preference is global and persisted

The view choice SHALL be global, persisted, and apply to the current and every later document. It SHALL hold the documents' view (Rendered by default, or Source) and whether Diff is read. Source chosen on a text/source file SHALL NOT change the documents' view. Diff SHALL carry over to files with changes only: another file SHALL open in its documents' view, or Source for text/source files. Stored values SHALL be `"rendered"`, `"source"` or `"diff"`; others MUST count as missing.

#### Scenario: Stored view mode is outside the supported enum
- **WHEN** the stored view preference is not `"rendered"`, `"source"`, or `"diff"`
- **THEN** it MUST be treated as missing and fall back to Rendered

#### Scenario: First visit defaults to Rendered
- **WHEN** the user opens UatuCode for the first time with no stored preference
- **AND** opens a Markdown document
- **THEN** the document is shown in Rendered view
- **AND** the view chooser indicates Rendered is active

#### Scenario: View-mode persists across reload
- **WHEN** the user switches a document's view to Source
- **AND** reloads the page
- **THEN** the active document is shown in Source view
- **AND** the chooser indicates Source is active

#### Scenario: Diff preference persists across reload
- **WHEN** the user switches the view of a changed file to Diff
- **AND** reloads the page
- **THEN** the active document is shown in Diff view
- **AND** the chooser indicates Diff is active

#### Scenario: View-mode applies across documents
- **WHEN** the user switches the view to Source while document A is open
- **AND** then opens document B (Markdown or AsciiDoc) via the Files pane
- **THEN** document B is shown in Source view

#### Scenario: Source on a code file
- **WHEN** the reader leaves Diff for Source on a `.ts` file and opens a Markdown document
- **THEN** the document opens in the view last chosen on a document, Rendered by default

#### Scenario: Diff meets a file without changes
- **WHEN** Diff is chosen and the reader opens a file without changes or without Git history
- **THEN** a document opens in Rendered or Source as last chosen on a document, and a text/source file in Source
- **WHEN** the reader then opens a changed file
- **THEN** it opens in Diff

#### Scenario: Reload while Diff is read
- **WHEN** the reader chooses Source on a document, then Diff, and reloads
- **THEN** a document without changes opens in Source on that device

#### Scenario: A file written a moment ago
- **WHEN** Diff is chosen and the reader opens a file that the change list does not know about yet
- **THEN** the file's own diff decides whether it opens in Diff

#### Scenario: A search result shown in Source
- **WHEN** a project search result opens in Source because Rendered cannot show the match
- **THEN** the stored choice is unchanged and the next document opens in it

### Requirement: Source view renders the file's raw text with the line-number gutter

Single Source view and split Source panes SHALL display the active document's verbatim on-disk text as a file-kind-highlighted code block with line-number gutter, without Markdown/AsciiDoc parsing or transformation. Whole-file identification, wrapping, line-number alignment, and copying SHALL follow the rules below.

#### Scenario: A whole-file Source block is mounted in single or split layout
- **WHEN** Source is rendered in either layout
- **THEN** its whole-file block MUST carry a distinguishing class so controls such as word-wrap can unambiguously distinguish it from fenced code blocks inside Markdown/AsciiDoc body content

#### Scenario: Wrap changes visual rows without changing logical lines
- **WHEN** Wrap is off, as it is for code until the reader turns it on
- **THEN** long lines SHALL scroll horizontally with one visual row per logical line

#### Scenario: Wrap on preserves logical line numbering
- **WHEN** Wrap is on, as it is for prose until the reader turns it off
- **THEN** long lines SHALL soft-wrap within available width, with each number aligned to its logical line's start, unnumbered continuation rows, and the next number aligned to the next logical line's start
- **AND** the gutter MUST NOT renumber wrapped continuation rows

#### Scenario: Source gutters remain synchronized in either Wrap mode
- **WHEN** Source is displayed with Wrap on or off
- **THEN** the gutter MUST NOT desynchronize from the code

#### Scenario: Source text is selected or copied with either Wrap setting
- **WHEN** the user selects or copies wrapped or unwrapped Source
- **THEN** line numbers MUST be excluded from selection and clipboard content
- **AND** copied source MUST preserve real file line breaks without inserting breaks at soft-wrap points

#### Scenario: Markdown source view shows raw markdown text
- **WHEN** a user views a Markdown document in single Source view
- **THEN** the preview body shows a syntax-highlighted code block containing the file's raw text, including markup tokens (`#`, `**`, `[..](..)`, fences, etc.)
- **AND** a line-number gutter is rendered beside the code

#### Scenario: AsciiDoc source view shows raw asciidoc text
- **WHEN** a user views an AsciiDoc document in single Source view
- **THEN** the preview body shows a syntax-highlighted code block containing the file's raw text, including markup tokens
- **AND** a line-number gutter is rendered beside the code

#### Scenario: Whole-file source block is distinguishable
- **WHEN** the source view is rendered for any file kind, in single Source view or in the Source pane of a split layout
- **THEN** the whole-file source block carries a distinguishing class (or equivalent attribute) that does not appear on fenced code blocks rendered inside Markdown / AsciiDoc body content

#### Scenario: Source pane in a split layout shows raw text with the line-number gutter
- **WHEN** a user views a Markdown or AsciiDoc document in side-by-side or stacked layout
- **THEN** the Source pane shows a code block containing the file's raw text
- **AND** a line-number gutter is rendered beside the code

#### Scenario: Wrap off scrolls long lines horizontally
- **WHEN** Wrap is off and a source file has lines wider than the pane
- **THEN** those lines do not wrap and the region scrolls horizontally
- **AND** each line number aligns one-to-one with a single visual row

#### Scenario: Wrap on keeps line numbers truthful to the code
- **WHEN** Wrap is on and a source line is wide enough to wrap across multiple visual rows
- **THEN** that line keeps its own number aligned to the start of the line
- **AND** the continuation rows of that line carry no number
- **AND** the following line's number aligns to where the following logical line begins (numbers do not drift or point at the wrong line)

#### Scenario: Copying wrapped source excludes line numbers and soft-wrap breaks
- **WHEN** Wrap is on and the user copies the source via the preview header's copy control
- **THEN** the copied text contains the file's code without any line-number text
- **AND** the copied text preserves the file's real line breaks and contains no breaks inserted at soft-wrap points

#### Scenario: The file fills the card
- **WHEN** a file is shown in Source, alone or beside Rendered
- **THEN** its rows run edge to edge in the card, as a diff's do, without a second box around them
- **AND** the only copy control for it is the preview header's

## ADDED Requirements

### Requirement: Source highlights front matter as such
In Source, a leading `---` or `+++` block of a Markdown file SHALL be highlighted as YAML or TOML, and the Markdown after it as Markdown. The text SHALL stay the file's own.

#### Scenario: Front matter ends in a list of tags
- **WHEN** a Markdown file starts with a `---` block whose last line is `tags: [a, b]`
- **THEN** that line looks like the other fields, not like a heading

### Requirement: Changing the view keeps the reading place
Changing between Rendered, Both, Source and Diff SHALL keep the source line at the top of the visible document at the top. In Both, the pane the reader last scrolled SHALL say which line that is. A change of view and back without scrolling SHALL return to the exact position. A Diff that does not show the line SHALL open at the nearest line it shows.

#### Scenario: Out of Both
- **WHEN** the reader scrolls to a section in Both and chooses Rendered or Source
- **THEN** that section is at the top of the chosen view

#### Scenario: There and back
- **WHEN** the reader goes from Rendered to Source and back, or from Rendered to Both and back, without scrolling
- **THEN** Rendered is where it was

### Requirement: A short preview shows one pane of Both
Where stacked panes would each be lower than 160 px, Both SHALL show one pane over the whole height, the one last scrolled or else Rendered, and offer a button among the view options that shows the other at the same place. Find and the outline SHALL show the pane they go to. With room again both panes SHALL return; the stored choices are unchanged.

#### Scenario: Chat and the terminal are open in a small window
- **WHEN** Both is shown in an 800 × 700 window with Chat and the bottom terminal open
- **THEN** one pane is shown, with **Show Source** or **Show Rendered** among the view options
- **AND** that button also reads `one at a time`, without a further row in the header
- **AND** Both's name and tooltip say the same, and the tooltip why
- **WHEN** the terminal is closed
- **THEN** both panes are shown and the button is gone

### Requirement: Both offers its two arrangements

While Both is the chosen view of a Markdown/AsciiDoc document, the header's view options SHALL offer a layout chooser: a radio control labelled **Side by side** and **Stacked**, in the view chooser's style and named for arranging Source and Rendered. It SHALL check the arrangement on screen, and SHALL be hidden only where each column would be narrower than about 18 times the root text size, or the preview itself than 42 times: only Stacked is possible there.

#### Scenario: Preview kind or view mode determines layout-chooser visibility
- **WHEN** Rendered, Source or Diff is the chosen view, or a text/source document or a non-document preview (commit view, review-score view, empty state) is active
- **THEN** the layout chooser SHALL NOT appear, also when the preview's width changes, such as by Chat opening or closing

#### Scenario: Both is chosen for a document
- **WHEN** the reader chooses Both on a Markdown or AsciiDoc document in a wide preview
- **THEN** the layout chooser appears among the view options with Side by side and Stacked
- **AND** the arrangement last chosen is the checked one, Side by side on first use

#### Scenario: Columns would be narrow
- **WHEN** the outline or the window's width makes both views stack
- **THEN** the layout chooser stays, with Stacked checked and Side by side on offer

#### Scenario: Side by side does not fit
- **WHEN** the preview is too narrow for two columns, as on a phone
- **THEN** both views are stacked and the layout chooser is hidden
- **AND** a stored side-by-side preference is unchanged

### Requirement: Both panes stay on the same section
While Both shows a document with headings, choosing an outline entry SHALL bring its heading to the top of Rendered and its line to the top of Source. A visible, persisted **Link scrolling** toggle, on by default, SHALL keep the pane the reader is not scrolling on the same place, block by block and in proportion between two. A `#` line inside a code block SHALL NOT count as a heading.

#### Scenario: Outline entry
- **WHEN** Both is shown and the reader chooses an entry in the outline
- **THEN** Rendered shows the heading and Source shows the line that makes it

#### Scenario: Scrolling one pane
- **WHEN** link scrolling is on and the reader scrolls Source to a section
- **THEN** Rendered shows that section
- **WHEN** the reader turns link scrolling off and scrolls Source again
- **THEN** Rendered does not move, and the choice holds after a reload

#### Scenario: Nothing to link by
- **WHEN** the document has no heading
- **THEN** the toggle is not offered and the panes scroll separately

### Requirement: Header controls keep their places
Switching views SHALL keep the view chooser in place. The actions SHALL stay with it, except where a compact touch header replaces a repeated title with the filename and uses the space for actions. View-specific options (arrangement, Link scrolling, diff layout, changes, Wrap) SHALL stay together below the toolbar or after the chooser. An unavailable action SHALL stand disabled while there is room. The title or filename SHALL use the width left.

#### Scenario: From Rendered to Source in a wide preview
- **WHEN** the reader switches from Rendered with a title in the header to Source, where Wrap appears
- **THEN** the chooser, Copy and Outline have not moved, and neither has the top of the document
- **AND** the element picker, which needs a rendered document, is disabled

#### Scenario: From Both to Diff
- **WHEN** the reader switches from Both to Diff in a wide preview
- **THEN** Unified and Side by side, the changes and Wrap are where Side by side and Stacked, Link scrolling and Wrap were

### Requirement: Preview choosers follow the keyboard conventions of radio groups
The view chooser, the layout chooser and the Diff style toggle SHALL each have one Tab stop, on the checked choice. The arrow keys SHALL move the focus to the next or previous visible choice, wrapping around, and select it.

#### Scenario: Arrow key changes the view
- **WHEN** Rendered has the focus and the reader presses Right Arrow
- **THEN** Both is focused and selected

#### Scenario: Tab leaves the group
- **WHEN** a choice has the focus and the reader presses Tab
- **THEN** the focus moves past the group's other choices

#### Scenario: Focus survives the rerender
- **WHEN** an arrow key changes the Diff style and the diff renders again
- **THEN** the focus is on the newly selected style

### Requirement: The preview header offers each document's views

The preview header SHALL expose one segmented radio chooser holding every way to show the document: Rendered/Both/Source/Diff for Markdown and AsciiDoc, Rendered/Source/Diff for HTML, and Source/Diff only for text/source files. **Both** SHALL show Source and Rendered together, and SHALL be the one checked choice while they are. The other choices SHALL each show that view alone.

#### Scenario: View segments reflect document kind and preview context
- **WHEN** the active document is text/source (for example `.ts`, `.py`, `.json`)
- **THEN** Rendered and Both SHALL NOT appear because there is no separate rendered representation

#### Scenario: Non-document and binary previews suppress view segments
- **WHEN** a non-document commit view, review-score view, empty state, or binary "preview unavailable" preview is active
- **THEN** the chooser SHALL NOT appear

#### Scenario: An unavailable view preference falls back for any document kind
- **WHEN** a document kind cannot provide the persisted preferred view
- **THEN** it SHALL fall back to the first segment (Source for text/source, Rendered for Markdown/AsciiDoc) without overwriting the preference

#### Scenario: A split view keeps every single view reachable
- **WHEN** side-by-side or stacked layout is active
- **THEN** the chooser SHALL remain visible so that Diff, Source or Rendered can replace both panes
- **AND** Both SHALL be the only segment that looks selected and the only one reported as checked

#### Scenario: Chooser appears with four segments for Markdown documents
- **WHEN** the active preview is a Markdown document
- **AND** the active layout is single
- **THEN** the preview header displays the view chooser with Rendered, Both, Source, and Diff segments

#### Scenario: Chooser appears with four segments for AsciiDoc documents
- **WHEN** the active preview is an AsciiDoc document
- **AND** the active layout is single
- **THEN** the preview header displays the view chooser with Rendered, Both, Source, and Diff segments

#### Scenario: Chooser appears with Source and Diff for text / source files
- **WHEN** the active preview is a text or source file (for example `.ts`, `.py`, `.json`)
- **THEN** the preview header displays the view chooser with Source and Diff segments only
- **AND** the Rendered segment is not shown

#### Scenario: Chooser appears without Both for HTML files
- **WHEN** the active preview is an HTML file
- **THEN** the view chooser offers Rendered, Source and Diff, and a stored split layout does not apply

#### Scenario: Chooser is hidden for non-document previews
- **WHEN** the active preview is a commit view, review-score view, or the empty state
- **THEN** the view chooser is not rendered in the preview header

#### Scenario: Chooser stays visible in split layouts so Diff remains reachable
- **WHEN** the active layout is side-by-side or stacked
- **AND** the active preview is a Markdown or AsciiDoc document
- **THEN** the view chooser is rendered in the preview header with all four segments
- **AND** the Diff segment is clickable

#### Scenario: Clicking Source or Rendered while in split shows that view alone
- **WHEN** the active layout is side-by-side or stacked
- **AND** the user clicks the Source or Rendered segment in the view chooser
- **THEN** the clicked view replaces the split and is the checked choice
- **AND** the layout chooser is gone

#### Scenario: Persisted preference not available for kind falls back to first available segment
- **WHEN** the persisted view preference is Rendered
- **AND** the active document is a text / source file (no Rendered segment is shown)
- **THEN** the chooser indicates Source is active
- **AND** the persisted preference value is unchanged

## REMOVED Requirements

### Requirement: Layout chooser in the preview header

**Reason**: The view chooser and the layout chooser were two rows of competing controls. Both is now one of the views, and only its arrangement is a separate choice.

**Migration**: `Both offers its two arrangements` replaces it.

### Requirement: Per-document Source/Rendered view toggle in the preview header

**Reason**: In a split, choosing Source or Rendered changed nothing on screen; it now shows that view alone, and Both names the combined view.

**Migration**: `The preview header offers each document's views` replaces it.
