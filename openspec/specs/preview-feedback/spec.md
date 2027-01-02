# preview-feedback Specification

## Purpose

Lets a reader point at parts of a rendered preview and send them, with their
source location, to the chat agent as feedback or edit requests.

## Requirements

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
Every quote SHALL contain the workspace-relative path, the line range when known, the quoted text, and for picked elements the element path, as plain text that names its source. The same format SHALL be read back from a sent message's text, so that a quote is recognised wherever only the text exists.

#### Scenario: A quote without known lines still names the file
- **WHEN** a quote's lines cannot be determined
- **THEN** the quote names the file and the quoted text and omits the line range

#### Scenario: A quote reads back as written
- **WHEN** a message's text is the user's words followed by quotes in the quote format
- **THEN** reading it back yields the same words and the same quotes, in order
- **AND** a text without a quote reads back as all words

#### Scenario: A pasted quote stays in the text it was pasted into
- **WHEN** the user's words or a review comment's note contain text in the quote format
- **THEN** reading the sent message back yields those words and that note unchanged, and no extra quote
- **AND** each quote in the sent message starts after a boundary line that rendered Markdown does not show

#### Scenario: A boundary line typed to the agent directly stays text
- **WHEN** a message typed in the agent's own interface contains the boundary line, with or without backslashes before it, followed by prose rather than a quote
- **THEN** reading it back yields that text unchanged, and no quote

#### Scenario: A note that reads like the omission line stays the note
- **WHEN** a combined quote's review note starts with a line worded like the "more elements not quoted" line
- **THEN** reading it back yields the combined quote with that note

#### Scenario: A file name with a line break keeps the quote's header on one line
- **WHEN** a quoted file's name or element path contains a line break or a backslash
- **THEN** the quote's header and element lines name it on one line, a backslash doubled and a line break written as `\n` or `\r`
- **AND** reading the quote back yields the original name and element path

### Requirement: Marked quotes are attachments of the draft
Every marked quote (a text selection, a set of picked elements, or a review comment) SHALL be attached to the selected conversation's draft as a quote attachment, shown as a chip in the composer's attachments strip beside staged images. Attaching a quote SHALL NOT change the draft's text.

#### Scenario: A quote lands in the composer as a chip
- **WHEN** the user adds a quote from `docs/page.html` lines 42–57
- **THEN** the selected conversation's composer shows a chip naming `page.html`, the lines and the element path
- **AND** the draft's text is unchanged

### Requirement: Quote chips name, show and remove their quote
Each quote chip SHALL name the file and the place (the line range and element path, or the number of elements of a set). It SHALL be a button whose accessible name says "Quote from <file>, <place>" and which opens the full quote read-only, and it SHALL have its own remove control. The strip's count SHALL name images and quotes separately.

#### Scenario: A chip opens its quote and can be removed
- **WHEN** the user chooses a quote chip
- **THEN** the full quote is shown read-only
- **AND** choosing the chip's remove control removes that quote only

#### Scenario: The count names images and quotes
- **WHEN** a draft holds one image and two quotes and the touch composer shows its attachments as a count
- **THEN** the count reads "1 image, 2 quotes"

### Requirement: Quote chips keep the file, the place and the note visible
A quote chip SHALL show the file and the place on lines of their own, and "with note" for a quote carrying a review note, never cut off. A long file name or element path SHALL be shortened in its middle (an element path keeping its first and last steps), the tooltip and accessible name keeping them whole. In touch mode the chip and its remove control SHALL be at least 44px targets.

#### Scenario: A long file's chip keeps its place and note
- **WHEN** a review comment on line 3 of `review/quarterly-architecture-review-notes-final-draft.md` is sent to the draft
- **THEN** its chip shows the file name shortened in the middle with its extension, "line 3 (p)" and "· with note", none of them clipped
- **AND** its accessible name is "Quote from quarterly-architecture-review-notes-final-draft.md, line 3 (p), with note"

### Requirement: Quote attachments are kept with the draft
Quote attachments SHALL be kept with the draft's text in this browser, per conversation: they survive a reload and are cleared when the message is sent. When a sent message returns to the composer (a refused send, an edited pending message, a restored history entry), its quotes SHALL return as quote attachments.

#### Scenario: Quotes survive a reload
- **WHEN** the user reloads the page with two quotes attached to a conversation's draft
- **THEN** that conversation's composer still shows both chips

#### Scenario: A refused send returns its quotes
- **WHEN** a message with a quote is refused by the agent
- **THEN** the typed text returns to the draft and the quote returns as a chip

#### Scenario: A send stopped while an image uploads returns its quotes
- **WHEN** the user sends a draft with a quote while one of its images is uploading, and the upload fails
- **THEN** nothing is sent, the typed text returns to the draft and the quote is shown again as a chip

#### Scenario: A side question waits for the quotes to go
- **WHEN** the draft holds a quote attachment and the user submits `/btw <question>`
- **THEN** the side question is refused, as with pending images, and the question and the quote stay in the draft

### Requirement: Quotes are sent as text after the user's words
On send, the composer SHALL send one plain-text message: the typed text, then each attached quote in the order added, separated by blank lines, so every agent receives the quotes as text. A message with quotes and no typed text SHALL be sendable. A slash command the agent lists SHALL NOT be sent while quotes are attached, as with attached images: the composer SHALL say so and keep the command and the quotes.

#### Scenario: Quotes follow the typed text
- **WHEN** the draft reads "Please fix:" with two quotes attached and the user sends it
- **THEN** the agent receives "Please fix:" followed by the two quotes as text, in the order added
- **AND** the composer's text and quotes are cleared

#### Scenario: A message of only quotes
- **WHEN** the draft has no text and one quote attached
- **THEN** Send is enabled and sends the quote

#### Scenario: A slash command does not carry quotes
- **WHEN** the draft reads `/reload` with a quote attached and the user sends it
- **THEN** nothing is sent, a message says a command cannot carry quotes, and the command and the quote stay
- **AND** when the agent's command list had to be loaded first, Send and the configuration control are enabled again once it is refused

### Requirement: The prompt size limit covers the quotes
A message whose typed text with its quotes exceeds the chat prompt byte limit SHALL NOT be sent. The composer SHALL say so, naming the size and the limit, and keep the text and the quotes.

#### Scenario: Too large to send
- **WHEN** the typed text with the attached quotes exceeds the chat prompt byte limit
- **THEN** nothing is sent, a message names the size and the limit, and the text and quotes stay

### Requirement: Sent quotes show as chips in the timeline
A user message, pending message or queued message with quotes SHALL show the typed text with the quotes as chips under it, also when the message is read back from the agent's own history. A message without quotes SHALL render as before.

#### Scenario: The timeline shows sent quotes as chips
- **WHEN** a message with two quotes has been sent, and later the page is reloaded
- **THEN** the message shows the typed text and two chips under it, each opening its quote

#### Scenario: A combined quote's note is read with it
- **WHEN** a sent message holds a combined quote of two elements followed by a review note whose first line reads like an element line (`Element:`)
- **THEN** the message shows one chip for the quote, with the note as part of it

### Requirement: Several picked elements make one combined quote
Several picked elements SHALL make one quote that names the path once and lists every element, in document order, with its element path, its line range when known and its text. A combined quote SHALL take at most 32 KiB of UTF-8, half the chat prompt limit: its elements' text is shortened to fit, and elements that still do not fit are left out with a marker saying how many.

#### Scenario: Several elements make one combined quote
- **WHEN** the user adds two picked elements of `docs/page.html`, a heading on line 7 and a paragraph on line 8
- **THEN** the draft gains one quote attachment, shown as one chip naming "2 elements", whose quote names `docs/page.html` once, then the heading's element path, line and text, then the paragraph's
- **AND** the elements are listed in document order, whatever order they were picked in

#### Scenario: A combined quote stays within its size limit
- **WHEN** the picked elements' text together exceeds the combined quote's size limit
- **THEN** each element's text is shortened, keeping its start and end, until the quote fits

### Requirement: Selected text can be added to chat
Selecting text in a rendered preview SHALL show an "Add to chat" action near the selection. Choosing it SHALL add one quote for the selection without leaving the preview.

#### Scenario: Add a text selection on desktop
- **WHEN** the user selects a sentence in rendered Markdown and chooses "Add to chat"
- **THEN** a quote for the sentence is attached to the selected conversation's draft
- **AND** the preview stays in view and a confirmation offers to open the chat

#### Scenario: Add a text selection in touch mode
- **WHEN** the user selects text on the Preview tab in touch mode and chooses "Add to chat"
- **THEN** the quote is added and the Preview tab stays active
- **AND** a confirmation offers to switch to the Chat tab

#### Scenario: No conversation selected
- **WHEN** no conversation is selected and the user chooses "Add to chat"
- **THEN** the agent menu for a new conversation opens with the last-used agent preselected
- **AND** choosing an agent creates the conversation and its draft holds the quote
- **AND** dismissing the menu adds nothing and creates nothing

### Requirement: A taken selection is cleared
Once a selection's quote is taken ("Add to chat", or "Add comment" in review mode), the selection SHALL be cleared: in this page directly, inside a rendered HTML page through a frame bridge command bound to the page's load. It SHALL be cleared only after the quote was added, and only while it is still the current selection of the same page load; a selection whose quote was not added (the agent menu dismissed, the review store refusing) SHALL stay.

#### Scenario: The selection is cleared in a rendered HTML page
- **WHEN** the user selects text inside a rendered HTML page and chooses "Add to chat" or, in review mode, "Add comment"
- **THEN** the page's selection is cleared and the action does not offer itself again

#### Scenario: A selection changed just before Add to chat
- **WHEN** the user selects other text in a Markdown or AsciiDoc preview and chooses "Add to chat" before the action has moved to the new selection
- **THEN** the quote is of the selection shown now, and that selection is cleared

#### Scenario: A selection whose quote was not added stays
- **WHEN** the user chooses "Add to chat" with no conversation and dismisses the agent menu
- **THEN** nothing is added and the selection, in this page or in a rendered HTML page, is still selected

### Requirement: A newer selection is not cleared
Inside a rendered HTML page, clearing a taken selection SHALL name the selection the page reported, and the page SHALL clear only that selection, so text selected after the quote was taken stays selected, even before the page has reported it.

#### Scenario: A selection made while the quote is added stays
- **WHEN** the user chooses "Add to chat" for a selection in a rendered HTML page and selects other text there before the quote is added
- **THEN** the quote is added and the newer selection stays selected

### Requirement: The confirmation offers the chat only when it is not in front
After a quote is added, the confirmation SHALL offer to open the chat (or show the Chat tab) only while the chat is not the surface in front.

#### Scenario: The chat already in front
- **WHEN** the desktop chat panel is open beside the preview and the user adds a quote
- **THEN** the confirmation says the quote was added without offering "Open chat"

### Requirement: The agent menu responds at once while the chat loads
When an add needs the agent menu before the chat has loaded its agents, the menu SHALL open at once with a loading row, SHALL be dismissed only by its Cancel or Escape while loading, and SHALL fill in place when the agents are known. The menu SHALL open below its anchor where it fits, else above it, else as low as fits on screen (above the touch tab bar), and SHALL be placed again when it fills.

#### Scenario: The first add while the chat loads
- **WHEN** no conversation is selected, the chat has not loaded its agents yet and the user chooses "Add to chat"
- **THEN** the agent menu opens at once with a loading row and a Cancel control
- **AND** a press elsewhere keeps it open
- **AND** once the agents are known the menu lists them with the last-used agent preselected

#### Scenario: The agent menu near the bottom of Preview
- **WHEN** the user chooses "Add to chat" for a selection at the bottom of Preview while the chat loads
- **THEN** the loading row and its Cancel show on screen, above the action where there is no room below
- **AND** the filled menu's agents show on screen too

### Requirement: Elements can be picked like an inspector
The preview SHALL offer an element picker that works the same with mouse, pen and touch. While it is on, a mouse or pen pointer SHALL highlight the element under it with its element path, a click or tap SHALL mark one element, and the page's own handlers SHALL NOT run. A confirm bar SHALL show at every size, with an action that adds the marked elements as one quote, Clear, and Cancel. Adding SHALL end picking; Cancel, the toggle and Escape in Preview SHALL end it without side effects.

#### Scenario: Pick an element in rendered HTML
- **WHEN** the user turns on the picker, hovers a heading in a rendered HTML page, clicks it and chooses "Add to chat"
- **THEN** a quote naming the heading's element path, line range and text is added
- **AND** the page's own click handler for that heading does not run

#### Scenario: Cancel picking
- **WHEN** the user presses Escape with the focus in Preview, or chooses Cancel, while picking
- **THEN** picking ends and nothing is added

#### Scenario: Escape in another surface while picking
- **WHEN** the user presses Escape in the chat composer or the terminal while picking
- **THEN** that surface receives the key and picking stays on, as it does for Escape in a dialog, a menu or the find bar
- **AND** in touch mode, Escape with the focus on the page itself while another tab is in front leaves picking on, with its marks kept

#### Scenario: Picking in touch mode
- **WHEN** the user turns on the picker in touch mode and taps an element
- **THEN** the element is outlined with its element path and the confirm bar adds its quote

#### Scenario: Rendered HTML keeps the marks inside the frame
- **WHEN** the user marks elements in a rendered HTML page
- **THEN** the marks live in the frame's picker, and the frame reports all of them to the host after each change
- **AND** the host adds them only when the user chooses the confirm bar's action

### Requirement: The confirm bar shows only with Preview
The picker's confirm bar SHALL show only while Preview is in front: another touch tab hides it (a split that keeps Preview beside that tab does not), and Preview coming back shows it again with the marks kept.

#### Scenario: The confirm bar stays with Preview
- **WHEN** the user turns on the picker on a phone, marks an element and switches to the Chat tab
- **THEN** the confirm bar is hidden and does not cover the composer
- **AND** switching back to Preview shows it again with the element still marked

### Requirement: Picker controls fit every screen
The picker's confirm bar SHALL show its status (a hint, the element path or the count) in full at every width, and SHALL stay above review mode's touch sheet while it is open. An element path label SHALL stay on the element it names, inside the picking area, and hide while that element is scrolled out of view. In touch mode the preview's action icons and the bar's buttons SHALL be at least 44 by 44 CSS pixels.

#### Scenario: The confirm bar fits a phone
- **WHEN** the user turns on the picker on a 390-pixel-wide phone and marks two elements
- **THEN** the bar shows "2 elements" uncut above its buttons, and every button is a 44-pixel target

#### Scenario: A label follows its element
- **WHEN** the user marks or hovers an element and then scrolls it out of view
- **THEN** its element path label is no longer shown over other content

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
- **AND** no element keeps a highlight or element path, also the one last tapped or hovered

### Requirement: Outlines stay within Preview
A marked element's outline SHALL stop at the edges of Preview's visible area, and a marked element scrolled out of it SHALL stay marked without an outline.

#### Scenario: A mark scrolled under the Chat pane
- **WHEN** a marked paragraph is scrolled past the bottom of Preview's pane in a stacked split
- **THEN** its outline ends at Preview's edge, does not draw over the Chat pane, and is gone while none of the paragraph shows
- **AND** the paragraph stays marked

### Requirement: A drawn box marks the blocks it covers
While the picker is on, a mouse press that moves 8 CSS pixels or more, or a touch or pen drag after a long press, SHALL draw a box instead of marking one element; on release the box SHALL add the blocks it covers to the set, keeping only the outermost. It SHALL ignore the page root, Uatu's own overlay and invisible or zero-size elements.

#### Scenario: A box started in the middle of a paragraph marks it
- **WHEN** the user starts a box in the middle of a paragraph and drags down over the next paragraph past its middle
- **THEN** both paragraphs are marked, with no need to start at an edge

### Requirement: A box counts a block by its covered height
Candidates SHALL be elements with a box of their own: not inline text or table cells, but including images. A candidate SHALL count when the box overlaps it horizontally by any amount and covers at least half of its height. A counted element SHALL be marked when it holds no candidate, is covered top to bottom, or holds no counted candidate; otherwise the counted candidates inside it SHALL be marked instead.

#### Scenario: A block barely touched is not marked
- **WHEN** a box covers less than half of a heading's height
- **THEN** the heading is not marked

#### Scenario: A list is marked whole when covered whole
- **WHEN** a box covers all of a list's height
- **THEN** the list is marked, not its items
- **AND** when the box covers only part of it, the items it covers by half or more are marked instead

### Requirement: A box can start on any element and end outside the frame
A box SHALL be drawn wherever its press starts in the picking area, also on a link, an image, a button or a draggable element, without navigating, selecting text or dragging. A mouse released outside the HTML frame SHALL still end the box there.

#### Scenario: A box can start on a link or an image
- **WHEN** the picker is on and the user starts a box on a link, an image, a button or a draggable element
- **THEN** the box is drawn and marks the blocks it covers, and nothing navigates, is selected or is dragged

#### Scenario: A box released outside the HTML frame
- **WHEN** the user draws a box with the mouse in a rendered HTML page and releases it outside the frame
- **THEN** the box ends at the release point and marks the blocks it covers

### Requirement: A finger scrolls while picking
While the picker is on, a one-finger or pen drag over the preview SHALL scroll it and mark nothing, and the marked set SHALL stay as it scrolls. The content SHALL follow the finger within the scroll bounds, vertically and horizontally, and, after the lift, fling on with the finger's velocity, slowing until it stops or another press stops it; a tap that stops a fling SHALL only stop it. A tap SHALL still mark an element, and the mouse wheel SHALL still scroll.

#### Scenario: A one-finger drag scrolls while picking
- **WHEN** the picker is on and the user drags one finger over the preview without holding first
- **THEN** the preview scrolls, nothing is marked, and elements already marked stay marked

#### Scenario: A flick flings on
- **WHEN** the picker is on and the user flicks one finger over the preview and lifts it
- **THEN** the preview keeps scrolling after the lift, slowing down until it stops


#### Scenario: A tap still marks
- **WHEN** the picker is on and the user taps an element
- **THEN** the element is marked

### Requirement: The picker scrolls the nearest scrolling area that can move
The picker's own scrolling (a finger's drag, its fling and a box held at an edge) SHALL scroll, on each axis, the nearest scrolling element around the pressed point that can still move in the drag's direction, then the ones around it, then the preview itself, as the browser's own scrolling would. It SHALL NOT scroll the page on an axis whose overflow the page hides from the user (`hidden` or `clip` on the root, or on the body when the body's overflow is the viewport's).

#### Scenario: A drag scrolls a scrolling area inside the page
- **WHEN** the picker is on over a rendered page whose document does not scroll but whose main area does, and the user drags one finger over that area
- **THEN** the main area scrolls with the finger and flings on, and the outlines of marked elements move with it

#### Scenario: A sideways drag pans wide content
- **WHEN** the picker is on and the user drags one finger sideways over a code block or table wider than the preview
- **THEN** that block scrolls sideways and the preview does not scroll

#### Scenario: A page that hides its overflow on an axis is not scrolled on that axis
- **WHEN** the picker is on over a rendered page that sets `html, body { overflow-x: hidden }` to hide an off-canvas element past its right edge, and the user drags one finger diagonally over it or holds a box at the picking area's right edge
- **THEN** the page scrolls vertically with the finger but never sideways, so the hidden element stays out of view

### Requirement: Uatu scrolls the picking area itself
While the picker is on with touch input, Uatu SHALL do the picking area's scrolling itself, so the browser never pans it and cannot take a touch before the long press decides what it is: the area SHALL be `touch-action: none` and its touchmoves SHALL be prevented, and pinch zoom SHALL be off there. Turning the picker off, or picking ending because the page reloaded or another file opened, SHALL restore the area's own touch behavior.

#### Scenario: The browser does not pan while picking
- **WHEN** the picker is on with touch input
- **THEN** the picking area is `touch-action: none` and pinch zoom is off there

#### Scenario: Ending picking restores native scrolling
- **WHEN** the user turns the picker off, or a reloaded page or another file ends picking
- **THEN** the area's own touch-action is back and the browser scrolls it again

### Requirement: The picker's own scrolling is immediate
The picker's own scrolling (a finger's drag, the fling after it, a box held at the edge) SHALL take effect at once, also where the page asks for smooth scrolling (`scroll-behavior: smooth`), in this page and in a rendered HTML page's frame.

#### Scenario: A smoothly scrolling page scrolls for the picker at once
- **WHEN** a rendered page sets `scroll-behavior: smooth` and a box is held at the picking area's bottom edge
- **THEN** the area scrolls on until the box takes in the content below, as on any page

### Requirement: A long press starts a box on touch and pen
While the picker is on, a touch or pen press held 350 ms without moving 8 CSS pixels SHALL start box mode: a mark SHALL show around the press point, large enough to be seen around the finger, the device SHALL vibrate briefly where it can, and the drag that follows SHALL draw a box and SHALL NOT scroll. Moving before then SHALL scroll instead. A long press released without moving SHALL mark nothing.

#### Scenario: A long press and a drag draw a box
- **WHEN** the user holds one finger still on the preview until the long-press mark shows, then drags
- **THEN** a box is drawn, the preview does not scroll, and on release the box marks the blocks it covers

#### Scenario: A long press released in place marks nothing
- **WHEN** the user holds one finger still until the long-press mark shows and lifts it without moving
- **THEN** nothing is marked or unmarked

### Requirement: A box the browser takes over is not lost
If the browser takes a touch in box mode and cancels its pointer, the box SHALL follow the touch until the finger lifts and mark what it covers then. A touch cancelled outright, or a cancelled mouse or pen box, SHALL mark the box drawn so far.

#### Scenario: A box the browser takes over is not lost
- **WHEN** the user drags after the long-press mark shows and the browser cancels the pointer to scroll
- **THEN** the box follows the finger and, when it lifts, marks the blocks it covers
- **AND** when the touch itself is cancelled, the box drawn until then is marked

### Requirement: Picking suppresses text selection and the touch callout
While the picker is on, the picking area SHALL NOT select text, show the long-press callout or loupe, drag a link or image, or zoom on a double tap, in this page and inside the HTML frame, and a selection already in it SHALL be cleared when picking starts. Turning the picker off SHALL restore them.

#### Scenario: A long press opens no callout while picking
- **WHEN** the picker is on and the user long-presses text, a link or an image
- **THEN** no text is selected, no callout opens and nothing is dragged

#### Scenario: Picking clears a selection
- **WHEN** text in the preview is selected and the user turns the picker on
- **THEN** the selection is cleared

#### Scenario: Turning the picker off restores selection
- **WHEN** the user turns the picker off
- **THEN** text in the preview can be selected again

### Requirement: A box dragged to the viewport's edge scrolls it
While a box is drawn with mouse, pen or touch, a pointer within 40 CSS pixels of an edge of the visible scrolling area SHALL scroll it, faster nearer the edge, until the drag ends or the pointer leaves that zone. That area SHALL be the nearest scrolling element in the picking area under the pointer that can move toward the edge, else the preview (below its sticky header and above the touch tab bar; in the HTML frame, the frame's page). The box SHALL keep its start in the content.

#### Scenario: A box held at the bottom edge takes in content below
- **WHEN** the user drags a box from near the top of a long document to the bottom edge of the preview and holds it there
- **THEN** the preview scrolls down, and on release the box marks the elements from its start to the pointer, including ones that were below the first screen

#### Scenario: A box held at a scrolling area's edge scrolls that area
- **WHEN** a rendered page's document does not scroll but its main area does, and the user holds a box at the bottom edge of that area
- **THEN** the main area scrolls down, and on release the box takes in the elements scrolled into it

#### Scenario: A box held at the bottom edge under review mode's sheet scrolls the preview
- **WHEN** review mode's touch sheet lies over the bottom of Preview and the user holds a box at Preview's bottom edge over the sheet's comment list
- **THEN** the preview scrolls down and the comment list does not

### Requirement: Marking actions follow review mode
While review mode is on, the marking actions and the picker toggle SHALL name the comment, also when review mode is turned on or off while picking. On desktop the review panel SHALL open inside the window, however narrow. In touch mode the review sheet SHALL stay inside Preview (the screen above the tab bar, or Preview's pane in a split), below Preview's header and with room above it for the picker's confirm bar.

#### Scenario: Review mode turned on while picking
- **WHEN** the user is picking elements and turns review mode on
- **THEN** picking goes on, the picker toggle is named "Pick elements to comment on" and the confirm bar offers "Add comment"
- **AND** in touch mode the confirm bar sits above the review sheet, whose Close stays reachable

#### Scenario: A short stacked pane keeps the sheet and the bar inside it
- **WHEN** review mode is on in Preview's pane of a stacked touch split (an unfolded iPhone Duo in portrait), with enough comments to fill the sheet, and the user turns the picker on
- **THEN** the sheet, its header and Close, and the picker's confirm bar above it are all inside the pane, and Preview's header stays uncovered
- **AND** the same holds in a stacked split narrow enough that the bar puts its status on a row above its buttons

#### Scenario: A narrow window keeps the review panel inside it
- **WHEN** the user turns review mode on in a 600-pixel-wide desktop window
- **THEN** the whole review panel is inside the window

### Requirement: Review mode collects comments and sends them together
Review mode SHALL let the user pin comments to selections or picked elements of the shown document, list them with their quotes, edit or remove them, and attach the shown document's comments to the chat draft, one quote attachment per comment holding its quote followed by its note, in document order. A set of several picked elements SHALL pin one comment that refers to all of them, listing each element's place and quote; it is sent as one combined quote followed by its note.

#### Scenario: Send a review
- **WHEN** the user pins three comments to a document and chooses "Send to chat"
- **THEN** the selected conversation's draft gains three quote attachments in document order, each holding its quote followed by its comment
- **AND** the draft's text is unchanged
- **AND** the review's comments are cleared after insertion

#### Scenario: Send while a note is saving
- **WHEN** the user sends immediately after editing a note, before the save finishes
- **THEN** the draft receives that note once and the sent comment clears without a conflict warning
- **AND** edits made after sending started, on this device or another, are kept

#### Scenario: Comments survive a reload
- **WHEN** the user reloads the page with two pending comments
- **THEN** both comments are still listed for that document

#### Scenario: A focused note is still waiting for its save
- **WHEN** the user types a note and the page becomes hidden or receives `pagehide` before the save timer fires
- **THEN** the page sends the pending edit with keepalive without waiting for blur
- **AND** a concurrent change to that note on another device is not overwritten

#### Scenario: A comment whose source changed is flagged
- **WHEN** the shown file changes so a comment's quoted text no longer appears at its lines
- **THEN** the comment is marked as possibly outdated and still keeps its original quote

#### Scenario: Several marked elements pin one comment
- **WHEN** review mode is on and the user marks a heading and a paragraph and chooses "Add comment on 2"
- **THEN** one comment is pinned, listing both elements' places and quotes in document order
- **AND** "Send to chat" attaches one combined quote for both elements followed by the comment's note

#### Scenario: Each quote of a comment on several elements is checked
- **WHEN** the file changes so only one of a comment's quoted elements no longer appears at its lines
- **THEN** the comment is marked as possibly outdated and only that element's quote is flagged

### Requirement: The review panel works on the shown file
The review panel SHALL list the shown document's comments first. Other files' comments SHALL be listed under a collapsed "Other files (N)" group by file name, without outdated flags and with a note that they are checked while their file is shown, each file with a control that opens it. "Send to chat" SHALL send only the shown document's comments; other files' comments SHALL stay pending.

#### Scenario: Other files' comments wait for their file
- **WHEN** the user has pending comments on two files and the preview shows one of them
- **THEN** the panel lists that file's comments, and the other file's under a collapsed "Other files (1)" naming it, with a control to open it
- **AND** "Send to chat" attaches only the shown file's comments and the other file's stay pending
- **AND** opening the other file lists its comments first, checked for outdated quotes, ready to send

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
