## ADDED Requirements

### Requirement: Results read and open from the keyboard
Each result's file heading SHALL start at the left, above its hits, keeping the end of a long path. Each hit's accessible name SHALL include its file and line. Enter in the query field SHALL open the first result shown. The arrow keys, Home, End, Page Up and Page Down SHALL move the focus among the hits and keep the focused one in view.

#### Scenario: Reading one hit alone
- **WHEN** a screen reader reads a hit
- **THEN** it hears the file path, the line number and the line

#### Scenario: Enter from the field
- **WHEN** results are shown and the user presses Enter in the query field
- **THEN** the first result opens at its match

#### Scenario: To the last result and back
- **WHEN** a hit has focus in a list longer than its pane and the user presses End, then Enter
- **THEN** the last hit has focus, whole and clear of the fade, and it is the one that opens
- **AND** Home does the same for the first

### Requirement: Opening a result keeps your place
Opening a result SHALL leave the results at their scroll position, except to bring a row cut off at an edge whole and clear of the fade, and mark that result as the selected one, visibly and to assistive technology, until another is opened or the results change without it.

#### Scenario: Opening a result far down
- **WHEN** the user scrolls the results and opens one
- **THEN** the results have not moved, and that result alone is selected (`aria-selected`)

#### Scenario: Opening a result cut off at the edge
- **WHEN** the user presses a hit of which the list's end shows only a part
- **THEN** the results move by the part that was missing, and the row is whole and clear of the fade

### Requirement: Results that go on are seen to go on
While the results list continues below its pane's edge, no more than its last row SHALL fade. At its end, or when every result fits, they SHALL NOT.

#### Scenario: Scrolling to the end
- **WHEN** more results are listed than the pane shows
- **THEN** the line at the bottom edge fades until the user has scrolled to the last one

### Requirement: A search can be cleared and takes its mark with it
With text in the query field, a `Clear search` control SHALL empty the query and the results and keep focus in the field. Clearing the search or hiding the Search pane SHALL remove the match it marked in the Preview, and SHALL leave the find bar's matches alone.

#### Scenario: Clearing after opening a result
- **WHEN** a result has been opened and the user activates `Clear search`
- **THEN** the field is empty and focused, no result is listed, and the Preview marks no match

#### Scenario: Hiding the pane
- **WHEN** a result has been opened and the user hides the Search pane
- **THEN** the Preview marks no match, and the query is there again when the pane is

#### Scenario: Escape goes back one step
- **WHEN** a hit has focus and the user presses Escape
- **THEN** the query field has focus and the query and results stand
- **AND** Escape there clears the query, as `Clear search` does, and Escape in the empty field returns focus to where the search was opened from, and closes the sidebar's drawer where it is one

### Requirement: A search survives leaving the workspace
The query, its match options and scope, and which result was opened SHALL be kept for the browser tab's session, per workspace. On return the pane SHALL search again once the files are indexed and the pane is shown. No matched text or file content SHALL be stored.

#### Scenario: To another workspace and back
- **WHEN** the user searches in one workspace, opens another in the same tab, and returns
- **THEN** the query and options are as they were, fresh results are listed and the opened one is marked

#### Scenario: Before the search has run again
- **WHEN** a restored query has not been searched for yet, as while the pane is folded
- **THEN** the pane's header gives no count and no verdict
- **AND** a finished search without a hit reads `No results` in the muted colour; only a pattern error or a failed search takes the error colour

### Requirement: An opened result stays marked
The match of the result opened last SHALL stay marked while its document is on screen, also after a change of view or a reload of the file, in each view that shows it. Marking it again SHALL NOT move the reader. It SHALL end with another result, another document, a find, or the search.

#### Scenario: From Rendered to Source
- **WHEN** the reader opens a result in Rendered and then chooses Source or Both
- **THEN** the same match is marked there

#### Scenario: Both beside a diagram
- **WHEN** the match is in a diagram's source and Both is shown
- **THEN** the diagram and the text in Source are both marked

### Requirement: Match options read on touch
In touch mode the match options' glyphs, in project search and in the find bar, SHALL be at least as large as the app's touch labels. The whole-word glyph SHALL carry a bracket under its letters.

#### Scenario: Telling the options apart on a phone
- **WHEN** the Search pane is shown on a touch phone
- **THEN** the case, whole-word and regular-expression glyphs are at least as large as a tab's label, and each keeps its name and pressed state

## MODIFIED Requirements

### Requirement: Activating a result opens the document at the match

Activating a result SHALL open its document in the reader's current view and reveal the match with preview find's highlight-and-reveal behavior. A match in a diagram's source SHALL reveal and mark the rendered diagram. Where the view cannot show the matched text, as for link URLs, heading markers and code-fence syntax, it SHALL fall back to Source, where the match is always present. Activation SHALL move keyboard focus to the preview.

#### Scenario: Match present in the current view

- **WHEN** the user activates a result whose matched text appears in the view they are already in
- **THEN** the document opens in that view, scrolls to the match, and highlights it

#### Scenario: Where the match lands
- **WHEN** the match is out of view, under the header or the tab bar, or in the lowest fifth of the visible area
- **THEN** it is brought to about a third of the way down that area, or as far as the document's end allows
- **WHEN** a diagram or an image above it then takes its height
- **THEN** it is brought back into view, until the reader scrolls, presses or types
- **WHEN** the reader opens the same result again
- **THEN** it is shown by the same rule

#### Scenario: A Source-view reader is not moved to Rendered

- **WHEN** a reader working in Source view activates any result
- **THEN** the document opens in Source view, because forcing Rendered would override a deliberate global preference on every result click

#### Scenario: Match inside a diagram
- **WHEN** a Rendered reader activates a result on a line of a Mermaid block
- **THEN** the document stays in Rendered, scrolls to that diagram and marks it with a frame that covers no text around it
- **WHEN** the reader activates a result for the same word in the text beside the diagram
- **THEN** the word in the text is highlighted, and no diagram is marked

#### Scenario: Match absent from the rendered view

- **WHEN** the user activates a result matching a link's URL, which the rendered view does not display
- **THEN** the document opens in Source view at that line with the match highlighted

#### Scenario: The rendered view holds fewer occurrences than the source

- **WHEN** the source contains occurrences the rendered view drops, so the activated result's ordinal exceeds what the rendered view offers
- **THEN** the view falls back to Source rather than highlighting a different occurrence, because without a source-to-rendered position map the correct one cannot be identified

#### Scenario: Focus follows activation

- **WHEN** the user activates a result
- **THEN** keyboard focus moves to the preview scroll container positioned at the match

#### Scenario: Keyboard traversal of results

- **WHEN** the user moves through results with the arrow keys and presses Enter
- **THEN** the focused result is activated
