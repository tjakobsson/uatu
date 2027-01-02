## ADDED Requirements

### Requirement: Find leads both panes of Both
While Both is shown, each step of the preview's find SHALL bring its current match into view in the pane that holds it, up, down and sideways, clear of the find bar. Linked scrolling SHALL bring the other pane to the same place and MUST NOT move the match out of view.

#### Scenario: A match in Source
- **WHEN** Both is shown side by side or stacked and the reader steps to a match far down in the Source pane
- **THEN** that match is in view in the Source pane, and Rendered shows its section

#### Scenario: A match past the end of a line
- **WHEN** lines are not wrapped and the current match lies beyond the right edge of its block
- **THEN** the block scrolls sideways until the match is in view

### Requirement: The find bar fits the surface it searches
The find bar SHALL never be wider than the surface it searches, in desktop and touch mode. Where the surface has no room for the field beside the buttons, the name of the surface, the field and the count SHALL take a first row and the buttons a second.

#### Scenario: A narrow Preview on a desktop
- **WHEN** Chat leaves the Preview 380 px wide and the reader opens find
- **THEN** the whole bar lies inside the Preview, its label and field uncut, with the buttons below them

### Requirement: The terminal's find bar takes its own strip
While it is open, the terminal's find bar SHALL take a strip above the terminal's lines and cover none of them. Closing it SHALL give the strip back.

#### Scenario: Finding in the first lines
- **WHEN** the reader opens find in a terminal whose output starts at the panel's top
- **THEN** the first line is in view below the bar

### Requirement: The preview's find bar covers no first line
While it is open, the preview's find bar SHALL take a strip above the document, which scrolls away with it while the bar stays in view. In Both the strip SHALL be above the panes. Opening and closing the bar SHALL NOT move the text of a reader who has scrolled.

#### Scenario: A short document
- **WHEN** the reader opens find in a document of one line
- **THEN** that line is in view below the bar, and back in its place once the bar closes

#### Scenario: Part-way down
- **WHEN** the reader has scrolled and opens find without a query
- **THEN** the text stays where it is on screen

### Requirement: Chat's find bar takes its own strip
While it is open, Chat's find bar SHALL take a strip between Chat's header and the transcript and cover neither. Each step SHALL bring its match into view clear of the day's header and of the way to the latest message.

#### Scenario: A match in the first message
- **WHEN** the reader opens find in Chat and steps to a match in the conversation's first message
- **THEN** the whole match is in view below the bar

#### Scenario: A match at the transcript's end
- **WHEN** the reader steps to a match while the transcript offers "Latest"
- **THEN** the match is above that button's strip

### Requirement: The find bar names what it searches

The find bar SHALL show the name of the surface it searches for as long as it is open, also when the field holds a query and its placeholder is gone.

#### Scenario: A query is typed in Chat's find bar
- **WHEN** the user opens find in Chat and types a query
- **THEN** the bar keeps showing "Chat" beside the field
- **AND** in a desktop panel it hangs below Chat's header and leaves the chooser reachable

## MODIFIED Requirements

### Requirement: The preview scroll container can hold keyboard focus

The preview scroll container SHALL be focusable so that it can receive keyboard
focus and respond to `Space`, `Shift+Space`, `PageUp`, `PageDown`, `Home`, and
`End`. Focus SHALL NOT be moved into the preview automatically as a side effect
of document selection, live reload, or follow-mode activity; it SHALL be
acquired only by user action, by dismissing the find bar, or when the
narrow-window sidebar drawer closes on what the user opened from it.

#### Scenario: Keyboard scrolling after focusing the document

- **WHEN** the user clicks the preview and presses `Space`
- **THEN** the document scrolls down by a page

#### Scenario: Focus is not stolen on document change

- **WHEN** the user is typing in the terminal and the preview loads a different document
- **THEN** keyboard focus remains in the terminal
