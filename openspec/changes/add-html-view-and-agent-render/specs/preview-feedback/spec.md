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
The preview SHALL offer an element picker. While it is on, the element under the pointer SHALL be highlighted with its element path, clicking SHALL add a quote for that element and end picking, and Escape SHALL cancel without side effects.

#### Scenario: Pick an element in rendered HTML
- **WHEN** the user turns on the picker, hovers a heading in a rendered HTML page and clicks it
- **THEN** a quote naming the heading's element path, line range and text is added
- **AND** the page's own click handler for that heading does not run

#### Scenario: Cancel picking
- **WHEN** the user presses Escape while picking
- **THEN** picking ends and nothing is added

#### Scenario: Picking in touch mode
- **WHEN** the user turns on the picker in touch mode and taps an element
- **THEN** the element is highlighted and a confirm control adds its quote

### Requirement: Review mode collects comments and sends them together
Review mode SHALL let the user pin comments to selections or picked elements of the shown document, list them with their quotes, edit or remove them, and insert them all as one draft message.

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

### Requirement: Pending review comments are kept per user and workspace on the Hub
Pending review comments SHALL be stored by the Hub per signed-in user and workspace, visible on every device of that user and of no other user. The store SHALL be bounded, refuse writes based on a stale revision, and announce changes to the user's other open pages.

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

### Requirement: Review comment lifetime is bounded
Comments SHALL be removed once sent to chat. Unsent comments SHALL expire 30 days after their last edit. A comment whose file no longer exists SHALL stay listed, flagged as missing, until it is removed or expires.

#### Scenario: Old unsent comments expire
- **WHEN** a comment has not been edited or sent for 30 days
- **THEN** it is no longer listed or stored

#### Scenario: A comment on a deleted file is flagged
- **WHEN** the file a comment points at is deleted
- **THEN** the comment is listed as "file missing" and can still be removed or sent
