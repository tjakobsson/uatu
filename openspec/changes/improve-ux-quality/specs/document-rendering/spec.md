## MODIFIED Requirements

### Requirement: Show the active file's type in the preview header
The preview header SHALL display a small chip next to the document title indicating the active file's type. The chip SHALL show it in Rendered, Source and Diff alike, and MUST be hidden when there is no type to show.

#### Scenario: Selected file type determines the chip label
- **WHEN** a document is selected
- **THEN** Markdown SHALL show `markdown`, and AsciiDoc SHALL show `asciidoc`
- **AND** other text files SHALL show the mapped highlight.js language identifier (e.g. `yaml`, `python`, `typescript`) when one is mapped

#### Scenario: An active text file has an unmapped extension
- **WHEN** the active non-Markdown, non-AsciiDoc text file's extension does not map to a known language
- **THEN** the chip SHALL read `text`

#### Scenario: A YAML file shows a `yaml` chip
- **WHEN** a user selects a `config.yaml` file
- **THEN** the preview header shows a chip reading `yaml`

#### Scenario: A Markdown file shows a `markdown` chip
- **WHEN** a user selects a `README.md` file
- **THEN** the preview header shows a chip reading `markdown`

#### Scenario: An AsciiDoc file shows an `asciidoc` chip
- **WHEN** a user selects a `README.adoc` file
- **THEN** the preview header shows a chip reading `asciidoc`

#### Scenario: An unmapped text extension shows a `text` chip
- **WHEN** a user selects a text file whose extension is not in the language map
- **THEN** the preview header shows a chip reading `text`

#### Scenario: Empty preview hides the chip
- **WHEN** no document is selected
- **THEN** no preview-header type chip is visible

#### Scenario: Diff keeps the chip's value
- **WHEN** a Markdown file is shown in Diff
- **THEN** the chip reads `markdown`

## ADDED Requirements

### Requirement: Short inline code is not broken
Inline code of up to 16 characters in a rendered document SHALL stay on one line. Longer code SHALL wrap.

#### Scenario: Two hyphens at a line's end
- **WHEN** `--` in backticks does not fit at the end of a line
- **THEN** both hyphens are on the next one

### Requirement: The preview says when it is busy
The preview SHALL be marked busy to assistive technology from the start of a load until its newest content, or the message in its place, is shown, and not after. A load that a newer one replaced MUST NOT end the newer one's wait.

#### Scenario: Settled
- **WHEN** a document, a code file, a diff, an image or an empty state has been shown, or the view has changed
- **THEN** the preview is not marked busy

### Requirement: Selecting code leaves the Copy control out
A selection dragged across a code block SHALL hold the code and the text around it, without the label of the block's Copy control.

#### Scenario: Select from above a block to below it
- **WHEN** the reader selects a paragraph, the code block after it and the next paragraph
- **THEN** the selected text has no `Copy` in it

### Requirement: Render GitHub alerts and task lists
A Markdown quote whose first line is only `[!NOTE]`, `[!TIP]`, `[!IMPORTANT]`, `[!WARNING]` or `[!CAUTION]` SHALL render as that alert, with its title and colour and without the marker. A Markdown or AsciiDoc task-list item SHALL show its checkbox, named by the item's text, and no list bullet. Neither SHALL loosen the sanitizer.

#### Scenario: Alert
- **WHEN** a document contains `> [!WARNING]` followed by quoted text
- **THEN** the preview shows an alert titled `Warning` holding the text
- **AND** the marker is not shown

#### Scenario: Other bracketed text stays a quote
- **WHEN** a quote's first line has an unknown kind or more text after the marker
- **THEN** it renders as an ordinary block quote

#### Scenario: Task list
- **WHEN** a document contains `- [x] Done`
- **THEN** the item shows one checked, read-only checkbox and no bullet
- **AND** the checkbox's accessible name is `Done`, without the text of any task nested in it
- **AND** `* [x] Done` in an AsciiDoc document shows the same

### Requirement: Lists have one rhythm in both formats
The items of an AsciiDoc list that hold only their text, or their text and a nested list, SHALL stand as close as those of the same Markdown list. An item with further blocks SHALL keep its paragraph spacing.

#### Scenario: The same list in both formats
- **WHEN** a Markdown and an AsciiDoc file hold the same bullet list with a nested item
- **THEN** its items are the same distance apart in both

### Requirement: AsciiDoc admonitions look like Markdown alerts
An AsciiDoc `NOTE`, `TIP`, `IMPORTANT`, `WARNING` or `CAUTION` admonition SHALL have the bar, the title and the colours that the Markdown alert of the same kind has, in both themes.

#### Scenario: The same warning in both formats
- **WHEN** a Markdown file and an AsciiDoc file each hold a warning
- **THEN** both show a bar at the left and the title `Warning` in the same colour, without a table around the text

### Requirement: Render AsciiDoc callouts as markers
Callout numbers in an AsciiDoc listing SHALL render as markers after the code they annotate, in highlighted and plain listings. Their HTML MUST NOT appear as text. The sanitizer SHALL admit only the `conum` class on that element.

#### Scenario: Callout in a highlighted listing
- **WHEN** a `[source,ruby]` listing contains `puts 1 # <1>`
- **THEN** the code is highlighted and followed by the marker `(1)`
- **AND** no `<b` appears in the text

### Requirement: Rendered content stays readable in both themes
Syntax colours in code blocks SHALL have a contrast of at least 4.5:1 against every surface code sits on, in both themes. A link focused from the keyboard in a rendered document SHALL show a visible focus ring in both themes.

#### Scenario: Syntax colours
- **WHEN** a highlighted code block is shown in the light or dark theme
- **THEN** each token has a contrast of at least 4.5:1 against its background

#### Scenario: Keyboard focus on a link
- **WHEN** the reader tabs to a link in a rendered document
- **THEN** the link has a solid outline at least 2 px wide

### Requirement: Copy leaves code uncovered where it always shows
On a device without hover, where a preview code block's Copy control is always visible, the control SHALL cover no code, and the block SHALL NOT reserve a strip for it when the code's first line ends before it.

#### Scenario: Long first line on a phone
- **WHEN** a code block's first line spans the block's width on a touch device
- **THEN** the Copy control covers none of it

#### Scenario: Short first line on a phone
- **WHEN** a code block's first line leaves room for the control on a touch device, however long the others are
- **THEN** that line and the Copy control share a row, with no empty strip above the line

### Requirement: The preview header stays pinned and opaque

The preview header SHALL remain pinned to the top of the preview pane while the document scrolls beneath it, with the preview controls (view, wrap, actions) inside it. It SHALL be opaque with a hairline at its lower edge, so nothing that scrolls under it shows through. In touch mode a stacked header SHALL keep only its title and its controls on screen once scrolled, and SHALL come to rest either whole or so.

#### Scenario: Content passes under the pinned header
- **WHEN** a document scrolls under the pinned header, in either theme
- **THEN** the header covers it completely, up to a hairline border and with no fade below it
- **AND** a keyboard focus ring on the preview pane stays complete along the header's edges

#### Scenario: Header stays visible while the document scrolls
- **WHEN** a user scrolls a long Markdown document in the preview
- **THEN** the preview header with the document title and path stays pinned at the top of the preview pane

#### Scenario: A phone reader scrolls down
- **WHEN** a document on a phone is scrolled past the header's path and facts rows
- **THEN** those rows pass under the title, and the title and the controls stay
- **AND** on a 390 px wide phone what stays is two rows, at most 100 px high, in every view
- **AND** the header's own box, the page's height and the document's position in it do not change
- **WHEN** the reader returns to the top
- **THEN** the rows are back

#### Scenario: A scroll ends part way
- **WHEN** a scroll by a finger, or a jump such as Next change, ends with the path and facts rows partly under the title
- **THEN** the document moves on to the nearer of the two, with the rows whole or gone, once the finger is up and the scroll has ended
- **AND** a document too short to scroll the rows away stays where the reader left it, so its last lines can be read

#### Scenario: A very narrow header
- **WHEN** a code file's Diff is shown in a 320 px wide touch preview, as beside a terminal on an unfolded iPhone Duo
- **THEN** the View menu's button is beside the title, and the change arrows and the document's actions share the row below

#### Scenario: A notice stays in view
- **WHEN** a reload notice or the out-of-date label shows in a stacked header
- **THEN** the header keeps all its rows while the reader scrolls

#### Scenario: Preview controls stay reachable while the sidebar is collapsed
- **WHEN** the sidebar is collapsed
- **THEN** the view chooser, Wrap and the document's actions remain in the preview header

### Requirement: Anchors into the document clear the pinned preview header at every depth
When a reader clicks any anchor whose target is anchored inside the current document, the scroll operation MUST land the visible target content below the bottom edge of the sticky preview header rather than behind it — regardless of the target element's type.

#### Scenario: All target elements clear the header through both anchor paths
- **WHEN** the in-page click handler directly scrolls a matching element or post-load scrolling resolves an inter-document cross-reference fragment
- **THEN** clearance MUST hold for `<h1>`–`<h6>` headings, Asciidoctor section wrappers `<div class="sect1">` through `<div class="sect5">`, and explicitly identified non-heading blocks
- **AND** non-heading examples include Asciidoctor `[#id]` anchors on tables or `[source]` listings and inline `[[id]]` anchors on paragraphs

#### Scenario: Scroll-container inset covers the header uniformly
- **WHEN** the preview stylesheet defines anchor clearance
- **THEN** it MUST reserve a top inset sufficient to clear the sticky header on the preview scroll container, via `scroll-padding-top` on the scrolling element hosting the header, uniformly for every target it can reveal
- **AND** it MUST NOT depend on an enumerated per-element-type `scroll-margin-top` list

#### Scenario: Clicking a top-level TOC entry positions the heading clear of the sticky header
- **WHEN** a reader clicks a TOC entry that targets a `==` (level 1) section in an AsciiDoc document
- **THEN** after the scroll the corresponding `<h2>` element's top edge is at or below the bottom edge of the sticky preview header (plus a sub-pixel tolerance)
- **AND** the heading text is fully readable, not covered by the header

#### Scenario: Clicking a deep TOC entry positions the heading clear of the sticky header
- **WHEN** a reader clicks a TOC entry that targets a `===`, `====`, or `=====` section in an AsciiDoc document
- **THEN** after the scroll the corresponding heading element's top edge is at or below the bottom edge of the sticky preview header (plus a sub-pixel tolerance)
- **AND** the heading text is fully readable

#### Scenario: Clicking a Markdown heading anchor positions the heading clear of the sticky header
- **WHEN** a reader clicks an `<a href="#section">` anchor that targets a Markdown heading rendered as `<h2 id="user-content-section">`
- **THEN** the heading element's top edge is at or below the bottom edge of the sticky preview header

#### Scenario: Clicking an intra-document cross-reference to a non-heading block clears the sticky header
- **WHEN** a reader clicks an intra-document cross-reference (e.g. `<<id>>` / `xref:#id[…]`) whose target id sits on a non-heading block such as a table or `[source]` listing carrying an Asciidoctor `[#id]` anchor
- **THEN** after the scroll the target block's top edge is at or below the bottom edge of the sticky preview header (plus a sub-pixel tolerance)
- **AND** the target block's leading content is fully readable, not covered by the header

#### Scenario: An inter-document cross-reference to a non-heading block clears the sticky header
- **WHEN** a reader clicks an inter-document cross-reference into a sibling document at a fragment whose id sits on a non-heading block nested in a deep section (e.g. `xref:other.adoc#block-id[…]`) and the in-app document load completes
- **THEN** after the post-load scroll the resolved target block's top edge is at or below the bottom edge of the sticky preview header (plus a sub-pixel tolerance)
- **AND** the target block's leading content is fully readable, not covered by the header

### Requirement: A document reads in one centred column
A rendered document's paragraphs, headings, rules, lists, quotes, code, tables and pictures SHALL share one column, centred in the card and no wider than about 90 characters at the reader's text size. A table or code block that needs more SHALL grow out of it to both sides, as far as the card allows; a diagram SHALL be centred on the same axis. A card narrower than the column SHALL be filled.

#### Scenario: A wide window
- **WHEN** a document with text, a short code block and a small table is shown in a 1920 px wide window
- **THEN** they share the same left and right edges, at most 680 px apart at the default text size, with equal room on both sides

#### Scenario: A table that needs more
- **WHEN** a table or a code line is wider than the column
- **THEN** it extends equally to both sides of the column, never past the card's margins, and scrolls sideways if that is not enough
- **AND** a table that needs at most a tenth more than the column keeps to it, where wrapping its cells makes it fit

### Requirement: Content that goes on sideways says so
A code block, a table, a Source view or a diff that scrolls sideways SHALL show at its edge that it goes on, on each side with hidden content and only there. The cue SHALL be the one Chat's code has: over the block's full height, the content fades out over the last 36px and a hairline marks the cut, at 3:1 or more on the code's surface. It MUST NOT take a pointer press, cover the Copy control or change what is copied.

#### Scenario: Scrolling a long line
- **WHEN** a code block's line is longer than the block
- **THEN** its right edge shows that it goes on
- **WHEN** the reader scrolls it to its end
- **THEN** only its left edge does

#### Scenario: A long line in a diff
- **WHEN** Diff shows a line longer than its column, unified or split, without Wrap
- **THEN** the column fades at that edge with the line at the cut, and its line numbers do not

#### Scenario: A wrapped diff in a narrow pane
- **WHEN** Diff is shown with Wrap in a pane 270 px wide, for a file without a last line break
- **THEN** every line and the note about the file's end wrap within it, a long word breaks, and no edge fades

#### Scenario: A table that nearly fits
- **WHEN** a table on a phone fits once its cells take less room around their text
- **THEN** they do, and it does not scroll

#### Scenario: Nothing hidden
- **WHEN** a block's content fits, or Source wraps its lines
- **THEN** neither edge shows a cue

### Requirement: The preview's margins follow its own width
The room around and inside the preview's card, and the width of its line-number columns, SHALL follow the width of the preview pane, not of the window. At 640 px of pane or less the preview SHALL have no card.

#### Scenario: A narrow pane in a wide window
- **WHEN** the sidebar, Chat or a docked terminal leaves the preview 600 px in a desktop window
- **THEN** its content runs the pane's width without a card, as on a phone

### Requirement: The preview tells apart why no document shows
With no document shown, the preview SHALL say whether the file list is still being read, no file has been chosen, or the workspace has no files yet. For a workspace without files it SHALL say that new files appear by themselves, and SHALL offer Chat, and the terminal when there is one.

#### Scenario: The first document is on its way
- **WHEN** the page opens and the file list has not arrived
- **THEN** the preview says that it is loading, and never `No document selected`

#### Scenario: The file list could not be read
- **WHEN** indexing fails before any file is listed
- **THEN** the preview says so and points to the retry in Files, and is not marked as loading

#### Scenario: Empty workspace
- **WHEN** a workspace without files opens
- **THEN** the preview is titled `No files yet` and offers Open Chat and Open Terminal
- **WHEN** a file is created in it
- **THEN** the file appears in the tree and the message is gone

### Requirement: A document kept through a lost connection is marked
While the live connection has been down for more than two seconds, the preview header SHALL say that the document shown may be out of date, without moving the document. It SHALL stop saying so once connected again.

#### Scenario: The connection drops
- **WHEN** the live connection has been reconnecting for three seconds
- **THEN** the header reads `May be out of date` beside the path and the document stays where it was
- **WHEN** the connection is live again
- **THEN** the label is gone

### Requirement: Code blocks and whole files can be copied
Every code block in a rendered document SHALL have a copy control, which copies its text to the system clipboard and briefly confirms it. A whole file in Source SHALL have none of its own: the preview header's Copy, in the same place in every view, copies it. The control MUST NOT appear on Mermaid diagrams (which render as inline SVG, not `<pre><code>`).

#### Scenario: A Markdown fenced code block exposes a copy control
- **WHEN** a Markdown document containing a fenced code block is rendered in the preview
- **THEN** the rendered `<pre>` contains a copy control

#### Scenario: A code file has one copy control
- **WHEN** a non-Markdown text file is shown in the preview
- **THEN** its `<pre>` contains no copy control, and the preview header's Copy copies the file

#### Scenario: Activating the copy control writes the code to the clipboard
- **WHEN** a user activates a copy control on a code block
- **THEN** the code block's textual contents are written to the system clipboard
- **AND** the control briefly shows a confirmation label before reverting

#### Scenario: Copying a Markdown code block omits the parser-synthesized trailing newline
- **WHEN** a user activates the copy control on a rendered Markdown code block
- **THEN** the single parser-synthesized trailing line break is omitted so single-line commands do not auto-execute when pasted into a terminal
- **AND** internal line breaks and intentional extra trailing blank lines are preserved

#### Scenario: Whole-file source views and AsciiDoc blocks copy verbatim
- **WHEN** a user activates the copy control for a whole file in Source or on an AsciiDoc listing or literal block
- **THEN** the clipboard receives the verbatim textual contents without stripping a trailing newline

#### Scenario: Mermaid diagrams do not show a copy control
- **WHEN** a Mermaid fenced block is rendered as a diagram
- **THEN** no copy control is added to the diagram

## REMOVED Requirements

### Requirement: Provide a copy-to-clipboard control on every code block

**Reason**: A whole file in Source had two controls that copied the same text.

**Migration**: `Code blocks and whole files can be copied` replaces it.

### Requirement: Keep the preview header visible while scrolling

**Reason**: Text smeared through the translucent header while scrolling, and a stacked header took much of a phone's screen.

**Migration**: `The preview header stays pinned and opaque` replaces it.

### Requirement: Anchors targeting in-document section ids clear the sticky preview header at every depth

**Reason**: The header no longer has a blurred falloff zone to clear.

**Migration**: `Anchors into the document clear the pinned preview header at every depth` replaces it.
