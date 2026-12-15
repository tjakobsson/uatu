# Spec Delta

## Purpose

Lets a reader point at parts of a rendered preview and send them, with their
source location, to the chat agent as feedback or edit requests.

## ADDED Requirements

### Requirement: Rendered elements trace to source lines
Block-level elements in rendered Markdown, AsciiDoc and HTML previews SHALL know the 1-based source line range they came from. Tracing MUST NOT change the visible rendering or weaken sanitization.

#### Scenario: A Markdown paragraph knows its lines
- **WHEN** a Markdown file's paragraph spans lines 12–14
- **THEN** a quote taken from that paragraph names lines 12–14

#### Scenario: An AsciiDoc block knows its lines
- **WHEN** an AsciiDoc section body block starts on line 30
- **THEN** a quote taken from that block names a range starting at line 30

#### Scenario: An HTML element knows its lines
- **WHEN** an HTML file's `<section class="pricing">` spans lines 42–57
- **THEN** picking that element yields lines 42–57

#### Scenario: Script-created elements fall back to their nearest traced ancestor
- **WHEN** a page script inserts an element that has no source position
- **THEN** a quote from it names the nearest traced ancestor's line range

### Requirement: One quote format serves every marking interaction
Every quote SHALL contain the workspace-relative path, the line range when known, the quoted text, and for picked elements the element path. It SHALL be inserted into the composer as editable plain text that names its source, followed by space for the user's note.

#### Scenario: A quote lands in the composer
- **WHEN** the user adds a quote from `docs/page.html` lines 42–57
- **THEN** the selected conversation's draft gains text naming `docs/page.html`, the lines, the element path and the quoted text
- **AND** the caret is placed after it so the user can type a note
- **AND** existing draft text is kept

#### Scenario: A quote without known lines still names the file
- **WHEN** a quote's lines cannot be determined
- **THEN** the inserted text names the file and the quoted text and omits the line range

#### Scenario: Long quoted text is shortened
- **WHEN** the selected text exceeds the quote length limit
- **THEN** the quote keeps its start and end, marks the omission, and keeps the full line range

### Requirement: Several picked elements make one combined quote
Several picked elements SHALL make one quote that names the path once and lists every element, in document order, with its element path, its line range when known and its text. A combined quote SHALL take at most 32 KiB of UTF-8, half the chat prompt limit: its elements' text is shortened to fit, and elements that still do not fit are left out with a marker saying how many.

#### Scenario: Several elements make one combined quote
- **WHEN** the user adds two picked elements of `docs/page.html`, a heading on line 7 and a paragraph on line 8
- **THEN** the draft gains one quote that names `docs/page.html` once, then the heading's element path, line and text, then the paragraph's
- **AND** the elements are listed in document order, whatever order they were picked in

#### Scenario: A combined quote stays within its size limit
- **WHEN** the picked elements' text together exceeds the combined quote's size limit
- **THEN** each element's text is shortened, keeping its start and end, until the quote fits

### Requirement: Selected text can be added to chat
Selecting text in a rendered preview SHALL show an "Add to chat" action near the selection. Choosing it SHALL add one quote for the selection without leaving the preview.

#### Scenario: Add a text selection on desktop
- **WHEN** the user selects a sentence in rendered Markdown and chooses "Add to chat"
- **THEN** a quote for the sentence is added to the selected conversation's draft
- **AND** the preview stays in view and a confirmation offers to open the chat

#### Scenario: Add a text selection in touch mode
- **WHEN** the user selects text on the Preview tab in touch mode and chooses "Add to chat"
- **THEN** the quote is added and the Preview tab stays active
- **AND** a confirmation offers to switch to the Chat tab

#### Scenario: No conversation selected
- **WHEN** no conversation is selected and the user chooses "Add to chat"
- **THEN** the agent menu for a new conversation opens with the last-used agent preselected
- **AND** choosing an agent creates the conversation and its draft contains the quote
- **AND** dismissing the menu adds nothing and creates nothing

### Requirement: Elements can be picked like an inspector
The preview SHALL offer an element picker that works the same with mouse, pen and touch. While it is on, a mouse or pen pointer SHALL highlight the element under it with its element path, a click or tap SHALL mark one element, and the page's own handlers SHALL NOT run. A confirm bar SHALL show at every size, with an action that adds the marked elements as one quote, Clear, and Cancel. Adding SHALL end picking; Cancel, the toggle and Escape SHALL end it without side effects.

#### Scenario: Pick an element in rendered HTML
- **WHEN** the user turns on the picker, hovers a heading in a rendered HTML page, clicks it and chooses "Add to chat"
- **THEN** a quote naming the heading's element path, line range and text is added
- **AND** the page's own click handler for that heading does not run

#### Scenario: Cancel picking
- **WHEN** the user presses Escape, or chooses Cancel, while picking
- **THEN** picking ends and nothing is added

#### Scenario: Picking in touch mode
- **WHEN** the user turns on the picker in touch mode and taps an element
- **THEN** the element is outlined with its element path and the confirm bar adds its quote

#### Scenario: Rendered HTML keeps the marks inside the frame
- **WHEN** the user marks elements in a rendered HTML page
- **THEN** the marks live in the frame's picker, and the frame reports all of them to the host after each change
- **AND** the host adds them only when the user chooses the confirm bar's action

### Requirement: Picked elements build up one set
Clicks, taps and boxes SHALL build up one set of at most 10 marked elements, each outlined. A click or tap on an unmarked element SHALL add it; on a marked element, or inside one, it SHALL remove that element. The set SHALL never hold an element together with one it contains, keeping only the outermost. The confirm bar SHALL show the number of marked elements (for one, its element path) and add the whole set as one quote ("Add N to chat").

#### Scenario: Clicks and taps build up a set
- **WHEN** the user clicks or taps three elements, then one of them again
- **THEN** two elements stay marked and outlined, and the confirm bar offers "Add 2 to chat"
- **AND** choosing it adds one combined quote for both and ends picking

#### Scenario: The set has a limit
- **WHEN** a click, tap or box would grow the set past 10 elements
- **THEN** the additions that do not fit are left out and the confirm bar says the limit was reached

#### Scenario: Clear empties the set
- **WHEN** the user chooses Clear with elements marked
- **THEN** no element is marked and picking goes on

### Requirement: A drawn box marks the elements inside it
While the picker is on, a press that moves 8 CSS pixels or more SHALL draw a box instead of marking one element; on release the box SHALL add the elements entirely inside it to the set, keeping only the outermost and ignoring the page root and invisible or zero-size elements. A box edge within 24 CSS pixels of the picking area's edge SHALL count as reaching past it.

#### Scenario: A box marks the outermost elements inside it
- **WHEN** the user drags a box over a paragraph and a list with its items
- **THEN** the paragraph and the list are marked, not the list's items
- **AND** elements only partly inside the box are not marked

#### Scenario: A box near the preview's edge reaches past it
- **WHEN** the user starts or ends a box within 24 CSS pixels of the picking area's edge
- **THEN** that side of the box counts as reaching past the edge, so blocks spanning the full width can be marked

### Requirement: A one-finger drag draws a box while picking
While the picker is on, a one-finger drag over the preview SHALL draw a box and SHALL NOT scroll the preview. Two-finger scrolling and the mouse wheel SHALL still scroll, and turning the picker off SHALL restore one-finger scrolling.

#### Scenario: A one-finger drag does not scroll while picking
- **WHEN** the picker is on and the user drags one finger over the preview
- **THEN** a box is drawn and the preview does not scroll

#### Scenario: Turning the picker off restores scrolling
- **WHEN** the user turns the picker off and drags one finger over the preview
- **THEN** the preview scrolls

### Requirement: Review mode collects comments and sends them together
Review mode SHALL let the user pin comments to selections or picked elements of the shown document, list them with their quotes, edit or remove them, and insert them all as one draft message. A set of several picked elements SHALL pin one comment that refers to all of them, listing each element's place and quote; it is sent as one combined quote followed by its note.

#### Scenario: Send a review
- **WHEN** the user pins three comments to a document and chooses "Send to chat"
- **THEN** the selected conversation's draft gains one message listing the three quotes, each followed by its comment, in document order
- **AND** the review's comments are cleared after insertion

#### Scenario: Comments survive a reload
- **WHEN** the user reloads the page with two pending comments
- **THEN** both comments are still listed for that document

#### Scenario: A comment whose source changed is flagged
- **WHEN** the file changes so a comment's quoted text no longer appears at its lines
- **THEN** the comment is marked as possibly outdated and still keeps its original quote

#### Scenario: Several marked elements pin one comment
- **WHEN** review mode is on and the user marks a heading and a paragraph and chooses "Add comment on 2"
- **THEN** one comment is pinned, listing both elements' places and quotes in document order
- **AND** "Send to chat" inserts one combined quote for both elements followed by the comment's note

#### Scenario: Each quote of a comment on several elements is checked
- **WHEN** the file changes so only one of a comment's quoted elements no longer appears at its lines
- **THEN** the comment is marked as possibly outdated and only that element's quote is flagged

### Requirement: Pending review comments are kept per user and workspace on the Hub
Pending review comments SHALL be stored by the Hub per signed-in user and workspace, visible on every device of that user and of no other user. The store SHALL be bounded, refuse writes based on a stale revision, and announce changes to the user's other open pages. A comment SHALL refer to at most 10 anchors (quoted places, each with optional lines and element path); comments stored with one anchor SHALL keep being read unchanged.

#### Scenario: Comments follow the user to another device
- **WHEN** the user pins a comment on a laptop and opens the same workspace on a phone
- **THEN** the phone lists the comment

#### Scenario: Another user does not see them
- **WHEN** a different Hub user opens the same workspace
- **THEN** none of the first user's comments are listed

#### Scenario: Concurrent edits do not overwrite each other
- **WHEN** two devices edit the comment list from the same revision
- **THEN** the second write is refused, the device re-reads, and neither edit is silently lost

#### Scenario: Open pages refresh after a change
- **WHEN** the user removes a comment on one device while another device shows the review list
- **THEN** the other device's list updates without a reload

#### Scenario: The store refuses comments beyond its cap
- **WHEN** the user pins a comment while the workspace already holds the maximum number of comments
- **THEN** pinning is refused with a message naming the limit and nothing is stored

#### Scenario: A comment with too many anchors is refused
- **WHEN** a client writes a comment with more than 10 anchors
- **THEN** the write is refused as invalid and nothing is stored

#### Scenario: Single-anchor comments are read as before
- **WHEN** the store holds comments written with one anchor
- **THEN** they are listed, flagged and sent exactly as before

### Requirement: Review comment lifetime is bounded
Comments SHALL be removed once sent to chat. Unsent comments SHALL expire 30 days after their last edit. A comment whose file no longer exists SHALL stay listed, flagged as missing, until it is removed or expires.

#### Scenario: Old unsent comments expire
- **WHEN** a comment has not been edited or sent for 30 days
- **THEN** it is no longer listed or stored

#### Scenario: A comment on a deleted file is flagged
- **WHEN** the file a comment points at is deleted
- **THEN** the comment is listed as "file missing" and can still be removed or sent
