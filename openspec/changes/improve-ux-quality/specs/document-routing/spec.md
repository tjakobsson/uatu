## ADDED Requirements

### Requirement: A missing document is said once, with ways to find it
An address without a document SHALL show `Document not found` with the path under it, one sentence that the file may have been moved, renamed or deleted, and two actions: one filters Files by the file's name, the other searches the workspace's text for it. The preview's other messages without a document SHALL also stand in one place only.

#### Scenario: A stale link
- **WHEN** the reader opens `docs/moved.md`, which is now `notes/moved.md`
- **THEN** the path is shown once, and **Find moved.md in Files** lists `notes/moved.md`

#### Scenario: On a touch screen
- **WHEN** the reader presses the same button on a phone
- **THEN** the Files tab shows the filtered list, without the software keyboard over it

### Requirement: Back and Forward restore the scroll position
Back and Forward SHALL return a document to the scroll position it had when the reader left it, in preference to its address's fragment. That position SHALL last for the page's lifetime, and only for the view and layout the document was left in. Opening a document any other way SHALL start at its top or its fragment, except the first one of a new page (see "A new page opens at the place its tab left").

#### Scenario: Back to a document shown in Both
- **WHEN** the reader returns with Back to a document they left scrolled in Both
- **THEN** each pane is where it was, and where there is room for one pane, the one that was shown is shown again

#### Scenario: Back after following a link
- **WHEN** the reader scrolls down a document, opens another and presses Back
- **THEN** the first document shows the place they left
- **AND** Forward does the same for the second

#### Scenario: Opening from Files
- **WHEN** the reader selects a document they read earlier
- **THEN** it opens at its top

### Requirement: A new page opens at the place its tab left
A page that opens the document its browser tab last showed in that workspace SHALL show the view it was left in, whatever the choice for other files, and go to the source line the reader had at the top. A fragment in the address SHALL win. In a file changed meanwhile it SHALL go to the same line of text, or the nearest unique line above it still there, or else the top. Only hashes, line numbers, the view's name and whether it stood alone SHALL be stored, for the tab's session.

#### Scenario: To another workspace and back
- **WHEN** the reader scrolls down a document, opens another workspace or the Hub in the same tab, and returns
- **THEN** the text they were reading is at the top of the visible document

#### Scenario: A search result shown in Source
- **WHEN** the reader's choice is Diff, a search result opens a changed document in Source, and the reader goes to another workspace and back
- **THEN** the document is shown in Source again
- **AND** the next changed file still opens in Diff

#### Scenario: The file has grown
- **WHEN** lines were added above that place meanwhile
- **THEN** the same text is at the top, not the same line number

#### Scenario: The text is gone
- **WHEN** nothing at or above the place is left in the file
- **THEN** the document opens at its top
