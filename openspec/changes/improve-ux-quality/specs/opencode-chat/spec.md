## ADDED Requirements

### Requirement: A waiting conversation is found from every way into Chat

Chat SHALL lead the user to a conversation in which a permission request or question waits. The collapsed Chat strip, the touch Chat tab and the conversation chooser SHALL say that one waits. Chat SHALL NOT move a user out of a conversation they have open.

#### Scenario: Chat is opened while a request waits
- **WHEN** Chat first opens in a workspace where a request waits and the user has not named a conversation
- **THEN** the most recent waiting conversation opens at the waiting request, unless the remembered conversation waits too
- **AND** a reload keeps the conversation the user had open

#### Scenario: The strip and the tab announce a waiting conversation
- **WHEN** a request waits in the workspace, also before Chat has been opened
- **THEN** the collapsed strip and the touch Chat tab show an amber disc and include "a conversation needs your answer" in their accessible names
- **AND** the strip shows "Needs your answer", or how many conversations wait when it is more than one, such as "2 waiting"

#### Scenario: The chooser marks what other conversations are doing
- **WHEN** the user opens the conversation chooser
- **THEN** every other conversation with a waiting request says "Needs your answer" after its title, and every other one that is working says "Working"
- **AND** a long title is shortened so that the mark stays in view, and typing a title's first letters still finds it
- **AND** a conversation's own "Working" goes when its work stops, also after the user has moved to another conversation
- **AND** every waiting conversation, the shown one included, stands in a "Needs your answer" group ahead of the days

#### Scenario: A request arrives in another conversation
- **WHEN** a request is raised in a conversation other than the one shown
- **THEN** the shown conversation and its draft stay as they are
- **AND** a control beside the chooser says how many conversations wait, such as "1 waiting", and opens the most recent one at its request
- **AND** it keeps the word at every width of Chat at 100% text

### Requirement: A Chat out of view says what its reply is doing

While Chat is out of view, the collapsed strip, the sidebar's and the rail's Chat toggles and the touch Chat tab SHALL show the same one state of the workspace's conversations: one needs an answer, one is working, or there is a new reply. Each state SHALL have a shape of its own that does not move, and SHALL be said in the control's accessible name.

#### Scenario: A reply runs and ends while Chat is closed
- **WHEN** a conversation works while Chat is out of view
- **THEN** all of them show the working mark, a broken ring at rest, and their names say "working"
- **WHEN** its reply ends, or other content lands in the shown conversation
- **THEN** they show the new-reply mark, a closed ring, and their names say "new reply"
- **AND** the strip says "Working" and "New reply" in words, and tooltips say what the names say

#### Scenario: Something waits as well
- **WHEN** a conversation needs an answer while another works
- **THEN** they show the amber disc and say that a conversation needs an answer, until it is answered

#### Scenario: The reply has been seen
- **WHEN** the user opens Chat
- **THEN** the new-reply mark goes, and closing Chat does not bring it back

### Requirement: A workspace without conversations offers to start one

While a workspace has no conversations, Chat SHALL say so in the transcript with a labelled button that starts one, and SHALL offer no control that needs a conversation.

#### Scenario: Chat opens in a workspace without conversations
- **WHEN** Chat has read an empty list of conversations
- **THEN** the transcript says "No conversations yet", names the agent and shows "Start a conversation", in touch mode at least 44px high
- **AND** Rename and the Tab stop to the message field are not offered
- **WHEN** the user activates the button
- **THEN** a conversation starts as from the header's New conversation, and focus is in its message field

### Requirement: A stopped reply says that it was stopped

A turn that ended by a stop SHALL keep a visible "Stopped" marker at its end, and its unfinished steps SHALL read as stopped rather than running. Both SHALL derive from the conversation status the agent reports.

#### Scenario: The user stops a running reply
- **WHEN** a turn ends as interrupted
- **THEN** a "Stopped" marker follows the turn's last content
- **AND** its tools, commands and reasoning that had not finished read "stopped" to assistive technology and show the stopped mark
- **AND** the word "Stopped" is shown once
- **AND** a step whose background worker still runs keeps its own status
- **AND** while such a worker runs, the Workers header reads "1 still working", with a tooltip and an accessible name saying that Stop ended the reply and not its workers

#### Scenario: The marker outlives the next turn
- **WHEN** another message is sent after a stopped reply, or the page is reloaded on the same device
- **THEN** the marker stays between the stopped reply and the next message

#### Scenario: A worker wakes the agent after the stop
- **WHEN** a background worker that outlived the stop wakes the agent without a new message
- **THEN** the marker stays where the reply was stopped, and what the agent does since follows it with its own status
- **AND** the composer states the state of that later work, not "Stopped"

#### Scenario: Undo is not a stopped reply
- **WHEN** a turn is interrupted because its message was undone
- **THEN** no marker is shown

#### Scenario: The composer leaves no gap for a stop it does not state
- **WHEN** a reply was stopped and the transcript shows its marker, also after a reload
- **THEN** the composer states nothing about it and keeps no empty line for it

### Requirement: Touch Chat leaves room for reading on foldable displays

Chat SHALL reclaim space from the empty message field and from message spacing on a short cover display without shrinking touch targets or changing how the transcript follows replies.

#### Scenario: An empty message field is at rest
- **WHEN** the user reads Chat on the cover in portrait or in either split view on the inner display
- **THEN** the empty, unfocused field uses one full touch target, at least 44 points high, and the actions retain their touch targets
- **AND** focusing the field or keeping a draft restores the usual editing space within the available height

#### Scenario: A short exchange fits below Today
- **WHEN** the user follows a reply on the cover in landscape
- **THEN** Chat uses tighter message spacing and leaves the timeline's bottom padding after the last reply instead of adding another message gap
- **AND** when the exchange fits beneath the pinned day, the first bubble clears its rule and the end of the reply stays visible

### Requirement: The send control names what it will do

The visible label of the send control, its accessible name and the keyboard hint SHALL state the same delivery for the current draft: send, queue, steer or ask. A change of label SHALL NOT move or resize the composer's controls.

#### Scenario: A turn runs
- **WHEN** a turn is running and the agent holds messages until it ends
- **THEN** the control reads "Queue" and the hint reads "Enter: queue"
- **AND** the control's tooltip and accessible description say that the agent cannot be steered during a reply
- **WHEN** the agent can steer the running turn with the current draft
- **THEN** the control reads "Steer" and the hint names Enter for steering and Alt+Enter for queueing

#### Scenario: Nothing runs
- **WHEN** no turn is running and nothing is held
- **THEN** the control reads "Send" and the hint reads "Enter: send"

#### Scenario: Nothing runs and queued messages are paused
- **WHEN** no turn is running and the draft would join a paused queue
- **THEN** the control reads "Queue", and its accessible name and the hint say that the queue resumes
- **AND** its description says that the queued messages go first, then this one
- **WHEN** the draft would steer past the queued messages
- **THEN** the control reads "Steer" and its description says that the message goes now and the queued messages follow it

#### Scenario: The hint names the keys that work
- **WHEN** the desktop layout shows the composer
- **THEN** one line below its controls names Enter for sending and Shift+Enter for a new line
- **WHEN** a key of a hardware keyboard is pressed in the message field in touch mode
- **THEN** the line shows there too and names Ctrl+Enter for sending and Enter for a new line
- **AND** it does not show while a software keyboard is open, nor while the composer keeps to one row

#### Scenario: The control is described to assistive technology
- **WHEN** the delivery of the current draft changes
- **THEN** the control's accessible description states what activating it does now: send, queue until the turn ends, steer the running turn or ask aside

### Requirement: Chat keeps keyboard focus when a control resolves itself

Focus SHALL NOT fall to the page body when Stop or a request's answer disables or removes the control that held it. It SHALL go to the next useful place without opening a software keyboard.

#### Scenario: The user stops a reply
- **WHEN** Stop is activated while it holds focus
- **THEN** focus moves to the message field, or in touch mode to the transcript

#### Scenario: The user answers a request
- **WHEN** a permission or question is answered from its card
- **THEN** focus moves to the next request that needs an answer, or else to the message field, or in touch mode to the transcript
- **AND** a user who moved focus elsewhere in the meantime is left there

#### Scenario: The answer is refused
- **WHEN** the answer cannot be delivered
- **THEN** the card's controls are available again and focus returns to the one that was used

### Requirement: Request cards separate what is asked from how to answer

A permission card SHALL show the command or resource in a padded code block, clear of its buttons. Allow once SHALL be the primary button and Allow always SHALL stand apart from it. A question SHALL say what it still needs beside its unavailable Answer, and a finished one SHALL show the chosen answer.

#### Scenario: A permission is asked
- **WHEN** a permission card offers its choices
- **THEN** Allow once comes first and is the only filled button, Reject follows it, and Allow always stands at the far side, on a row of its own where the card is narrow
- **AND** in touch mode each is at least 44px high and wide

#### Scenario: A question is not answered on purpose
- **WHEN** a question offers its choices
- **THEN** the button that ends it without an answer is labelled "Decline", its tooltip says that the agent is told, and the finished card says "Declined"

#### Scenario: A request waits
- **WHEN** a card still needs its answer
- **THEN** its border and its "Needs your answer" badge are amber, as the strip's, the tab's and the chooser's marks are

#### Scenario: A question has no answer yet
- **WHEN** the step on screen needs an answer and has none
- **THEN** its Answer or Next button is marked unavailable, and a line beside it, which also describes the button, says what is missing
- **AND** both change as soon as an option is chosen or text is typed, without moving the button

#### Scenario: A question is submitted without a required answer
- **WHEN** the user submits a question that still needs an answer
- **THEN** the message appears beside that question's options and is associated with them
- **AND** focus moves to the first control that answers it, and the message goes once an answer is given
- **WHEN** "Type your own answer" is chosen and its field is empty
- **THEN** the field is marked invalid, "Type your answer." stands beside it and describes it, and focus is in it

#### Scenario: A question waits behind another request
- **WHEN** a question waits its turn
- **THEN** its card says so once, in its badge, and shows the question and its choices as text without controls

#### Scenario: Choices lie below the answer row
- **WHEN** a question's card is taller than the room above its answer row and choices are hidden behind the row
- **THEN** the choices fade into the row under a downward arrow, which goes once the last one is in view

#### Scenario: The user types an own answer
- **WHEN** "Type your own answer" is chosen
- **THEN** its field has the padding and at least the height of Chat's other text fields

#### Scenario: A question was answered
- **WHEN** a question has been answered and its agent reports the answer
- **THEN** the finished card's summary shows it without being opened

#### Scenario: A permission was answered
- **WHEN** a permission has been answered
- **THEN** the closed card's row keeps the command or resource, shortened to the row, beside the outcome
- **AND** it says how many more resources were asked for, and its arrow says whether the row is open

### Requirement: Chat text stays legible and its small controls reachable

User and agent messages SHALL share one text family. Chat labels SHALL be at least 11px. Step summaries SHALL be at least 24px high, and 44px in touch mode; prompt-rail dots at least 24px high, and 36px there. File names in text SHALL have a target at least 28px high there. The transcript SHALL have a short accessible name.

#### Scenario: The prompt rail has less room than its dots need
- **WHEN** the transcript is too short for the dots at their full height
- **THEN** the rail scrolls by whole dots, each at its full height, with the dot of the prompt being read in view and a fade where there are more
- **AND** the rail and its targets stay within the transcript, clear of the header and the message field, and a transcript under 96px has none

#### Scenario: A rail dot is pointed at
- **WHEN** the pointer rests on a dot or the keyboard focuses it
- **THEN** a label beside it says that the dot jumps to the user's message and shows the beginning of that message without its markup
- **WHEN** a finger taps a dot
- **THEN** the label stays about two seconds after the tap, or until another part of the page is touched
- **WHEN** Chat opens or the transcript scrolls under a pointer that has not moved since
- **THEN** no label shows

#### Scenario: A conversation grows its second prompt
- **WHEN** the rail appears or goes
- **THEN** the transcript's text keeps its width, because the rail's room is always reserved

#### Scenario: File names stand in neighboring list items
- **WHEN** a touch reply lists file names, one to an item
- **THEN** the items stand far enough apart for each name to have 28px of its own

#### Scenario: File names stand on neighboring lines
- **WHEN** a reply in touch mode has file names on lines that follow each other
- **THEN** each has a target of at least 28px, which may reach into the space between the lines, and each name's own letters open that name
- **AND** a line with a file name is as high as any other line, while the reply streams and when it is finished

#### Scenario: Chat is read on a page that rests below scale 1
- **WHEN** Chat shows on an iPhone Duo, whose page rests at 0.75
- **THEN** messages are at least 12 points on the glass and the text that supports them at least 11
- **AND** the controls of the header, the composer, the request cards and the configuration sheet are at least 44 points high there, step summaries and rail dots at least 36, and file names and the headers of the work cards at least 28

#### Scenario: The context usage is a target
- **WHEN** the desktop composer shows the context usage as a control
- **THEN** it is at least 24px high
- **AND** it reads like "32% context" where the composer has room for the word, and "32%" where it does not

#### Scenario: A reply is read in a wide Chat
- **WHEN** the transcript is wider than about 80 characters
- **THEN** prose lines end at about 80 characters, and code and tables may use the full width

#### Scenario: Chat's corner lies under the glass
- **WHEN** Chat's surface reaches a rounded corner of the display
- **THEN** the header's first row, the message field's border and the configuration sheet's border stay clear of the curve, also while the field has focus

#### Scenario: A narrow panel shows the configuration
- **WHEN** the desktop panel is too narrow for one row of composer controls, with any pointer
- **THEN** the configuration, Stop and Send stay on one row, and what does not fit beside them, the context usage first, moves below it
- **WHEN** the configuration control is still too narrow for all three
- **THEN** the model's name keeps its room: the reasoning level drops its symbol first, then its word, then the mode is left out, and only a name that has the control to itself is shortened
- **AND** a very long name is shortened before the mode or the level is left out
- **AND** the symbol never shows without its word
- **AND** a mode or level that is left out stays in the control's accessible name
- **AND** the mode directly follows the model's name, also a shortened one, and free room stands before the chevron

#### Scenario: The configuration control reads as a chooser
- **WHEN** the composer shows the configuration control
- **THEN** it carries a chevron and a tooltip naming what can be chosen

#### Scenario: A new conversation's model changes before the first message
- **WHEN** the opening line is shown and the user picks another model or mode
- **THEN** the line names the new choice

#### Scenario: A new conversation starts
- **WHEN** a conversation is created
- **THEN** the opening line says with which agent, and names the model and mode only where they are known

### Requirement: Each message says who wrote it

Every message in a conversation SHALL have an accessible name with its author and its time. The user's own messages SHALL be named "You", the agent's by the agent's name.

#### Scenario: A screen reader moves through the messages
- **WHEN** a conversation shows a user message and a reply from 07:47
- **THEN** they are named "You, 07:47" and "<Agent>, 07:47"
- **AND** a message without a known time is named by its author alone

#### Scenario: A subagent's transcript is read
- **WHEN** the reader opens a subagent's transcript
- **THEN** its prompts are named by the parent agent and its replies "Subagent"

### Requirement: Chat shows where there is more

A step's row SHALL name the command or file it acted on and carry an arrow that says whether it is open. A code block SHALL show at its edge that a line goes on past it.

#### Scenario: A finished step is collapsed
- **WHEN** a tool or command row is shown closed or open
- **THEN** its arrow points along the row when closed and down when open
- **AND** a long command or path is shortened to the row

#### Scenario: A line of code is wider than its block
- **WHEN** a reply's code runs past the block's edge
- **THEN** the code fades out over the last 36px at that edge and a hairline marks the cut, until the reader has scrolled to the line's end
- **AND** the edge it was scrolled away from fades in the same way
- **AND** a browser without scroll-driven animations shades the edge instead

#### Scenario: A code block shows its controls on a touch screen
- **WHEN** a finished code block shows Wrap and Copy for a coarse pointer
- **THEN** their row has their full touch height, and the first line of code begins below it
- **AND** a tap on the first line reaches the code

#### Scenario: Long lines wrap unless the reader chose otherwise
- **WHEN** a reply shows code and the reader has not chosen on this device
- **THEN** long lines wrap in every block, also while the reply streams
- **WHEN** the reader activates Wrap on any completed block
- **THEN** the choice changes for every code block in Chat, each control states it, and the reading position stays
- **AND** a reload on that device keeps the choice
- **AND** Copy still writes the source line breaks

### Requirement: Streaming text does not repeat unrelated layout work

While reply text streams, Chat SHALL measure the work region and the prompt rail only when something they depend on has changed. A table's header row SHALL NOT show as text first.

#### Scenario: A table begins at the end of the streamed text
- **WHEN** a streaming reply ends in a table's header row and the row below it does not yet settle whether it is a table
- **THEN** that row is held back rather than shown as text with pipes, and it shows as a table or as text as soon as that is settled or the reply ends

#### Scenario: Text streams under an unchanged work region
- **WHEN** a reply grows and neither the work region's content nor its size changes
- **THEN** the work region is not measured again

### Requirement: An empty conversation says how to begin

A conversation without messages SHALL name its agent, say what the agent can see, offer example prompts and name the main controls. An example SHALL fill the message field and MUST NOT send it.

#### Scenario: The reader opens a conversation without messages
- **WHEN** a conversation has no message, nothing pending and no error to report
- **THEN** the transcript shows the introduction, starting at its first line however short the panel is
- **AND** it names only controls and delivery that the agent and the UI mode have
- **AND** it leaves with the first message

#### Scenario: The reader picks an example
- **WHEN** the reader activates an example
- **THEN** its text is in the message field, after any draft that was there, with focus in the field
- **AND** nothing is sent

### Requirement: A short desktop panel keeps a useful transcript

In a desktop panel under 36rem high, Chat SHALL give its room to the transcript: Workers and Pending SHALL fold to their headers unless the reader opened them, and the composer SHALL keep to its field and its actions. From a panel height of 180px plus 15rem the transcript SHALL keep at least 180px beside running work with no notice shown.

#### Scenario: The terminal takes part of the window
- **WHEN** a running turn, a worker and a queued message are shown and the panel becomes shorter than 36rem
- **THEN** both cards fold to their one-line headers, and the transcript is at least 180px high at the published height
- **WHEN** the panel is given its height back
- **THEN** the cards that folded by themselves are open again

#### Scenario: The reader opens a card in a short panel
- **WHEN** the reader opens a folded card
- **THEN** it stays open until the reader closes it, also while its work changes and the panel changes height
- **WHEN** even the headers do not fit and the reader activates Show work
- **THEN** the sheet shows the cards as they are in a panel with room

#### Scenario: The composer of a short panel
- **WHEN** the short panel is wide enough for the actions beside a field of at least 240px at the usual text size
- **THEN** they share one row, and a draft that needs more than one line gets a row of its own, above the actions, until it is empty
- **AND** the keyboard hint, guidance and the plan's chip give way, the chip unless it carries a warning, and context use stands beside the workspace's name

### Requirement: The conversation's title has a row of its own

In a desktop panel up to 36rem wide the conversation chooser SHALL take the header's full width, with the header's actions beside the workspace's name. On a phone the counts of waiting and of new conversations SHALL stand beside the workspace's name wherever the header shows it on its own line.

#### Scenario: An ordinary title in a narrow panel
- **WHEN** Chat is 340px wide, at 100% or 200% text
- **THEN** the chooser is as wide as the header's content, and Rename, New conversation and Collapse stand above it inside the panel
- **AND** in a narrow header, and at enlarged text, the count of waiting conversations may show its number alone, its words in its name and tooltip

#### Scenario: Something waits on a phone
- **WHEN** another conversation waits while Chat is open at 390px
- **THEN** "1 waiting" stands on the workspace's line with a target at least 36 points high that ends above the chooser
- **WHEN** the header has one row, as on a phone on its side
- **THEN** it stands beside the chooser as a pill as high as its text needs, inside a target as high as the row

#### Scenario: The names above it have little room
- **WHEN** the workspace and agent names do not fit the header's first row
- **THEN** the workspace's name is shortened first, is left out when no readable part of it fits, and the agent's is shortened only after that

#### Scenario: A rename is cancelled with Escape
- **WHEN** Escape is pressed in the rename form
- **THEN** the form closes without renaming, and focus returns to Rename

### Requirement: The keyboard passes the transcript in either direction

Chat SHALL offer one Tab stop before the transcript that leads to the message field, and one before the message field that leads to the conversation chooser, each visible while focused. The prompt rail SHALL be one Tab stop, on the prompt being read, with the arrow keys, Home and End moving along it.

#### Scenario: From the message field to the chooser
- **WHEN** a keyboard user in the message field presses Shift+Tab and then Enter
- **THEN** focus is on the conversation chooser, however long the transcript is

#### Scenario: Along the prompt rail
- **WHEN** the rail has focus and the user presses an arrow key, Home or End
- **THEN** focus moves to that dot, its label shows, and the rail scrolls to it

## MODIFIED Requirements

### Requirement: Chat adapts to the desktop split, touch, and software-keyboard viewports

Preview and Chat SHALL remain stateful on desktop, and co-visible where the row has room for both; touch SHALL use a full-screen Chat tab with keyboard-aware geometry. Foreground recovery, caret movement, and request answering SHALL preserve reading position and keep focused controls reachable without page zoom.

#### Scenario: Desktop Chat changes panel state or touch Chat opens, resizes, or dismisses the software keyboard
- **WHEN** desktop Chat changes panel state or touch Chat opens, resizes, or dismisses the software keyboard
- **THEN** In desktop mode Preview and Chat SHALL be co-visible primary surfaces sharing the main work area alongside the existing sidebar and independently dockable terminal; where the row has no room for both, an opened Chat SHALL cover Preview until it is collapsed or something is opened in Preview.
- **AND** Collapsing, expanding, or resizing the Chat panel MUST NOT remount either surface or lose its state.
- **AND** In touch mode Chat SHALL occupy its own full-screen tab surface.
- **AND** The composer SHALL remain reachable above the visual viewport and safe-area inset while the software keyboard is present, and keyboard opening, resizing, or dismissal MUST NOT hide the input or cause the current reading position to jump.

#### Scenario: Touch Chat returns to the foreground or the keyboard pans rather than shrinks the page
- **WHEN** touch Chat returns to the foreground or the keyboard pans rather than shrinks the page
- **THEN** The touch surface's geometry SHALL follow the viewport that is actually visible.
- **AND** It SHALL be re-derived whenever the page returns to the foreground and not only when the platform announces a viewport change, so a keyboard dismissed while the app was backgrounded leaves no keyboard-sized surface behind and the user does not have to open and dismiss the keyboard to recover the full height.
- **AND** Detection of the software keyboard SHALL hold on platforms that pan the page under the keyboard rather than only shrinking it.

#### Scenario: Pinned tracks expand or a text caret moves while the keyboard is present
- **WHEN** pinned tracks expand or a text caret moves while the keyboard is present
- **THEN** While the keyboard is present the pinned progress tracks SHALL yield so the composer stays inside the visible viewport, and every pinned track that can grow SHALL be bounded, so no combination of populated and expanded tracks can push the composer out of view.
- **AND** Moving the text caret inside a chat text control MUST NOT move the conversation's reading position, even when the platform pans the viewport to follow the caret.
- **AND** A reading-position correction withheld while the page is hidden SHALL be applied once the page is visible again rather than dropped.

#### Scenario: A request text control gains or loses focus on a touch device
- **WHEN** a request text control gains or loses focus on a touch device
- **THEN** While a text control that belongs to a request has focus on a touch device, the surface SHALL give the transcript the visible band: chrome that cannot be used while the keyboard is open SHALL sit beneath the keyboard rather than above it, so the band above the keyboard belongs to the transcript and the request; it SHALL reappear as the keyboard dismisses; the transcript SHALL keep enough scroll room below its last entry that a request at the end of the conversation can still be lifted above the keyboard.
- **AND** The focused control SHALL be kept inside the visible viewport once the keyboard geometry has settled.
- **AND** Focusing that control MUST NOT change the page's scale.
- **AND** When focus leaves the request, the surface SHALL return to its normal arrangement.

#### Scenario: Preview updates while the conversation stays visible
- **WHEN** a desktop user prompts the agent and it modifies the currently
  previewed document
- **THEN** the live preview updates while the conversation, its streaming
  output, and the composer remain visible

#### Scenario: Desktop collapse and reopen preserves both surfaces
- **WHEN** a desktop user collapses the Chat panel and reopens it
- **THEN** the same conversation, draft, loaded history, and reading position
  are retained
- **AND** the Preview document and scroll position are unchanged
- **AND** terminal attachment and visibility are unchanged

#### Scenario: iPhone keyboard keeps composer visible
- **WHEN** a touch user focuses the Chat composer and the software keyboard
  reduces the visual viewport
- **THEN** the composer remains fully visible above the keyboard and bottom
  safe area
- **AND** the timeline resizes without placing the active content behind the
  composer

#### Scenario: Returning from the background restores the surface
- **WHEN** a touch user focuses the composer, backgrounds the app with the
  keyboard open, and returns to it with the keyboard dismissed and no
  viewport-change notification from the platform
- **THEN** the Chat surface again fills the visible viewport with no
  keyboard-sized strip below it
- **AND** the composer is reachable without opening and dismissing the
  keyboard again
- **AND** the conversation shows the reading position it held

#### Scenario: A panned keyboard is still a keyboard
- **WHEN** the software keyboard opens on a device that pans the page upward,
  so the strip occluded below the visible viewport is smaller than the
  keyboard itself
- **THEN** Chat treats the keyboard as present
- **AND** the pinned progress tracks give up their rows as they do when the
  keyboard shrinks the viewport without panning

#### Scenario: Pinch zoom is not a software keyboard
- **WHEN** the browser magnifies the page and reduces the visual viewport at a
  non-default scale
- **THEN** Chat retains its last normal-scale layout and keyboard state without
  treating the zoom as a keyboard or correcting the browser's zoom pan
- **AND** normal viewport measurement resumes when the scale returns to normal

#### Scenario: Expanded progress tracks cannot displace the composer
- **WHEN** the task list, the subagent list, and the background-task list are
  all populated and expanded while the keyboard is open
- **THEN** the composer and its send control remain inside the visible
  viewport
- **AND** the transcript absorbs the reduction instead of the composer

#### Scenario: Moving the caret does not move the conversation
- **WHEN** a touch user moves the text caret inside the composer or a
  request's answer field and the platform pans the visible viewport to follow
  it
- **THEN** the conversation's reading position is unchanged
- **AND** repeated pans during one caret movement do not each reposition the
  transcript

#### Scenario: The transcript holds still while an answer is typed
- **WHEN** a touch user has a request's answer field focused and the platform
  autoscrolls the transcript while the caret is dragged
- **THEN** the transcript returns to the position that keeps the field in view
- **AND** it scrolls freely again once the field loses focus

#### Scenario: Resolving a focused answer removes the answering state
- **WHEN** answering, rejecting, or a remote update removes a focused request
  field, including on a browser that emits no focusout for a removed node
- **THEN** the editing and answering state is cleared and the detached field no
  longer holds the transcript
- **AND** the normal tabs and chrome return and the transcript can scroll freely

#### Scenario: Answering temporarily preserves the reader's follow choice
- **WHEN** a reader following the newest content answers a request and its
  temporary positioning hold ends
- **THEN** following resumes for the agent's next message
- **AND** a reader who was already reading older content is not forced to follow
- **AND** an explicit transcript gesture or Latest action ends the answer hold

#### Scenario: A live refresh preserves an actual answer hold
- **WHEN** an authoritative snapshot refresh cancels pending scroll work while a
  focused request field is held in its parent or drill-down timeline
- **THEN** the retained field is held again after the refresh
- **AND** a hold already ended by explicit reader action is not resurrected

#### Scenario: Dragging a question choice scrolls the conversation
- **WHEN** an upward transcript drag starts on a radio or checkbox choice
- **THEN** following pauses as it does for the same drag starting on its label
- **AND** caret gestures inside text-editing controls do not pause following

#### Scenario: A keyboard resize and pan together keep the answer visible
- **WHEN** a touch user is answering a request and the visual viewport's height
  and offset change together while the chat surface retains its layout height
- **THEN** the focused field and its submit and cancel controls are repositioned
  inside the new visible band without waiting for another viewport notification
- **AND** a subsequent pan with no height change does not reposition the transcript

#### Scenario: A direct focus transfer holds the new answer field
- **WHEN** focus moves directly between two independently answerable request
  fields without leaving the answering state
- **THEN** subsequent platform autoscroll is corrected for the newly focused
  field rather than the previous field
- **AND** the previous field's timeline hold is released

#### Scenario: Returning with retained answer focus restores the hold
- **WHEN** the app returns from the background with a request's answer field
  still focused and without a new focus event
- **THEN** the field's timeline hold is restored in its parent or drill-down
  transcript
- **AND** later caret autoscroll is corrected after foreground recovery settles

#### Scenario: Answering a request on touch puts the chrome under the keyboard
- **WHEN** a touch user focuses a request's free-form answer field and the
  software keyboard opens while the task, subagent and background-task tracks
  are populated and the conversation has a composer
- **THEN** the composer and the pinned tracks lie beneath the keyboard's edge
  rather than above it
- **AND** the chat header remains visible
- **AND** the answer field and the request's submit and cancel controls are
  inside the visible viewport
- **AND** the field and its submit and cancel controls sit directly above the
  keyboard's edge, with the conversation filling the band above them
- **AND** the composer and the pinned tracks are back above the keyboard's
  former edge once it dismisses

#### Scenario: A parent request pill cannot override child answer clearance
- **WHEN** a parent request is outstanding while a child request is answered in
  the pushed drill-down with the keyboard open
- **THEN** the answering keyboard inset takes precedence over the pill's normal
  reservation even if the pill's hidden attribute is unset
- **AND** the child's field and action row remain above the keyboard

#### Scenario: Focusing the answer field does not zoom the page
- **WHEN** a touch user focuses a request's free-form answer field
- **THEN** the page's scale is unchanged
- **AND** the field's text renders at the same size as the composer's

### Requirement: Chat separates identity from conversation controls
The Chat header SHALL place workspace and agent identity above the conversation selector; in a narrow desktop panel the actions share its row, and a one-row touch header leaves it out. The agent identity shown SHALL be the selected conversation's owning agent. Conversation controls SHALL remain usable without competing with identity text at the minimum supported panel width.

#### Scenario: Desktop Chat uses an uncrowded two-row header
- **WHEN** Chat is open in the desktop side panel
- **THEN** workspace and agent identity occupy a row above the conversation selector
- **AND** the conversation selector and actions remain within the header width

#### Scenario: The identity row follows the conversation
- **WHEN** a user switches from a conversation owned by one agent to a conversation owned by another
- **THEN** the identity row names the newly selected conversation's agent

### Requirement: Desktop expanded work retains a useful conversation band
In desktop UI mode, with any pointer, expanded cards SHALL prefer 50% of measured remaining layout height for conversation, bounded to 200–420px, rather than the 20%/32–96px reserve above. Whole measured headers/actions MAY reduce this reserve to the existing lesser-of-16px-or-10% emergency floor. Independent panel scrolling, headers, selected-pane short-window priority and reachable composer/Stop SHALL remain intact. Touch expanded allocation SHALL remain unchanged.

#### Scenario: Expanded desktop work shares remaining space with conversation
- **WHEN** two long work panels expand with 720px remaining after fixed chrome and fitting action minima
- **THEN** conversation retains 360px and the cards share 360px through separate scrollports
- **AND** short windows yield conversation space to measured whole headers/actions rather than clipping Stop

### Requirement: Touch pending messages and workers use compact deliberate disclosures

Pending and worker disclosures SHALL be bounded with truthful visible-row counts. Choices SHALL be retained separately per conversation and UI mode in a page-local cache bounded to 200 conversations. Touch SHALL default collapsed; desktop SHALL auto-open new active batches subject to deliberate collapse. Accessible row density, safe actions, dismissal, and independent reading ownership SHALL remain intact.

The collapsed touch defaults are an explicit exception to desktop automatic expansion.

#### Scenario: Touch Chat shows pending messages and working, unresolved, or finished worker occurrences across updates and reselection
- **WHEN** touch Chat renders empty or nonempty pending-message and worker sets, including updates or reselection
- **THEN** Touch chat SHALL show at most one initially collapsed pending-message summary and one initially collapsed worker summary, omitting an empty summary.
- **AND** Pending text SHALL identify only nonzero steer/queued categories without repeating the total, such as `1 queued` or `2 steers · 1 queued`.
- **AND** Its header SHALL be at least 28 points high and its inline pending actions at least 36, with independent 12px gaps including before Remove, preserving existing confirmations.
- **AND** Cards SHALL share compact delivery labels and message content on a line where space permits rather than forcing three rows; long messages and warnings SHALL remain readable.

#### Scenario: Touch worker summaries distinguish current activity from uncertainty
- **WHEN** a touch worker summary includes current, unverified, dismissed, or settled occurrences
- **THEN** Worker text SHALL identify Working, Unresolved and Finished occurrences, omitting zero-count groups; Finished SHALL include confirmed terminal failures/stops without implying successful completion.
- **AND** Checking status and unverified task activity SHALL count under Unresolved, not Working or Finished.
- **AND** A request positively linked to the current task SHALL show Needs your answer and count under Working.
- **AND** Dismissed counts SHALL NOT be visible; when no visible workers remain the whole worker card SHALL be absent.

#### Scenario: Touch disclosure choices survive work updates and navigation
- **WHEN** touch pending or worker disclosure state is displayed or updated, including history replay or returning with empty or nonempty summaries
- **THEN** New work, replay and settlement SHALL update the summaries without automatically expanding touch details.
- **AND** Deliberate per-conversation expansion SHALL survive repaint, reselection and viewport changes within the page without leaking to other conversations.

#### Scenario: Pending messages use multiline, image-containing, or enlarged-text presentations
- **WHEN** pending messages are displayed, including single-line default-text, multiline, image-containing or enlarged-text presentations
- **THEN** Pending message leading SHALL scale with text size, preserving 14px type/20px leading at default size and 28px/40px at 200% root text.
- **AND** Multiline glyph rectangles SHALL remain vertically separated; enlarged multiline and image-containing cards SHALL grow naturally within the existing dock scroller without horizontal overflow or reduced mutation targets.

#### Scenario: Pending actions retain replacement wrapping and paused-batch Send access
- **WHEN** pending-message actions are displayed, including after replacement changes or with paused steers and collapsed entries
- **THEN** After replacement changes the available actions, pending footers and action groups SHALL shrink to their card's content width and long labels such as `Send now + paused steers` SHALL wrap without clipping or truncation.
- **AND** Paused-batch Send SHALL retain a 44px target in Pending's independent content pane, available even with entries collapsed; the count header SHALL remain visible outside that pane.
- **AND** Existing confirmation wording, cancellation without mutation and confirmed paused-batch delivery semantics SHALL remain unchanged.

#### Scenario: Pending and worker cards retain nonhorizontal geometry and accessible actions
- **WHEN** pending or worker cards are displayed on desktop or touch, whether or not replacement changes their actions
- **THEN** Cards and their shared height budget SHALL NOT acquire horizontal scrolling.
- **AND** Actions SHALL retain at least 32px targets with 8px gaps on desktop, and at least 36 points with 12px gaps in touch mode, and SHALL be fully exposable within all clipping ancestors.

#### Scenario: The reader expands pending or worker details while replacement, batch, or operation warnings exist
- **WHEN** pending or worker details are expanded or collapsed, with or without replacement, batch or operation warnings
- **THEN** Expanded pending details SHALL retain delivery order and existing edit/remove/convert/Send now actions.
- **AND** Expanded worker details SHALL retain inspection, truthful terminal outcomes, available shell output and existing parent/worker-stop safeguards.
- **AND** Replacement consequences, paused-batch warnings and applicable batch Send, and actionable operation failure/uncertainty SHALL remain visible outside collapsed details.

#### Scenario: Desktop UI mode receives a new active batch, a deliberate collapse, repaint, mode switch, or temporary null selection
- **WHEN** desktop pending or worker disclosures are displayed or updated, including new batches, finished-only history, deliberate collapse, repaint, mode switches or temporary null selection
- **THEN** In selected desktop UI mode, Workers SHALL automatically open when a new batch of visible Working or Unresolved occurrences first appears, and Pending SHALL automatically open for a new nonempty batch, including paused entries, except in the short panel that "A short desktop panel keeps a useful transcript" describes.
- **AND** Deliberate collapse SHALL hold until that card's visible Working/Unresolved or pending batch becomes empty; further arrivals SHALL NOT reopen it.
- **AND** Ending a batch SHALL leave its current open state alone and clear the collapse veto for the next batch.
- **AND** Finished-only history SHALL NOT invent a new active batch.

#### Scenario: Disclosure retention distinguishes gestures from refresh with or without an active batch
- **WHEN** pending or worker disclosures are displayed or interacted with in any conversation and UI mode, including finished-only history with no active batch
- **THEN** Choices SHALL be retained separately per conversation and UI mode in a page-local cache bounded to 200 conversations, without inheriting another conversation's choice or treating automatic expansion, mode changes or delayed programmatic toggle echoes as user gestures.
- **AND** Null selection during refresh SHALL NOT end a batch.
- **AND** Native pointer/keyboard changes SHALL survive a live repaint before their deferred toggle event arrives.
- **AND** Canonical rows, independent pane offsets, focus and reading-anchor ownership SHALL remain unchanged.

#### Scenario: Expanded worker details render active, unresolved, settled, and stoppable occurrences
- **WHEN** expanded worker details render any active, unresolved, settled or stoppable occurrences
- **THEN** Expanded worker details SHALL show one flat list: Working and Unresolved workers first, then Finished history ordered newest first from available execution timestamps, without a separate Finished disclosure.
- **AND** Each occurrence SHALL have one whole-row inspection target.
- **AND** Names SHALL remain readable at at least 14px and metadata at at least 13px, subject to the documented compact-density exceptions.
- **AND** Occurrences offering Stop SHALL use two lines within the existing 44px action height: task title first, then the actual reported agent, model and explicitly cumulative Σ usage.
- **AND** Missing metadata SHALL NOT be invented.
- **AND** Settled and inspection-only rows SHALL retain the approved single-line density exception of at most 28px at default text scale.
- **AND** State-specific glyphs SHALL distinguish working, unresolved, finished, failed and stopped; required activity/evidence wording SHALL remain readable without redundant repeated terminal labels.
- **AND** Unresolved and settled glyphs SHALL NOT imply live execution.
- **AND** Stop SHALL remain a separate 44px target with an 8px gap and a semantic accessible name identifying its worker; its visible label SHALL be Stop, or Stopping… while pending.
- **AND** Existing compact desktop target exceptions SHALL remain unchanged.

#### Scenario: Worker summary dismissal, Stop authority, parent labeling, or operation feedback changes
- **WHEN** a worker summary, its actions or operation feedback is presented or updated, including before dismissal, Stop authority or parent labeling changes
- **THEN** The compact main header SHALL use a small chevron rather than a native triangle, expose its expanded state accessibly, and contain Dismiss finished on the right in the same row, without a footer or duplicate finished count.
- **AND** Dismiss finished SHALL persist view-only hiding through the personal per-conversation dismissal seam without displaying hidden counts or deleting provider history.
- **AND** Short or empty lists SHALL NOT reserve unused height after dismissal.
- **AND** Restore finished SHALL be absent, with no replacement visible control.
- **AND** Settled results and inspection SHALL remain reachable from the timeline.

#### Scenario: Worker action authority remains independent of display wording
- **WHEN** worker metadata and native validation determine which Stop actions can be enabled
- **THEN** Enabled Stop worker SHALL require current ownership, retained exact-occurrence authorization and fresh native validation.
- **AND** Only confirmed live background workers or verified unsettled native shell jobs after process exit SHALL offer this action.
- **AND** Unverified control SHALL disable Stop independently of activity wording.
- **AND** Only verified live workers SHALL cause the parent Stop label to read Stop parent.

#### Scenario: Dock feedback and counts stay consistent across UI modes
- **WHEN** Chat reports send, dock-mutation or automatic-background status or outcomes on desktop or touch, including failed, unavailable or meaningful unknown states
- **THEN** Successful sends, dock mutations and automatic-background outcomes SHALL be silent; failed, unavailable and meaningful unknown guidance SHALL remain persistent.

#### Scenario: Disclosure policy and counts follow selected UI mode in every work state
- **WHEN** pending and worker disclosures are rendered in any state or selected UI mode, including empty and finished-only states
- **THEN** Desktop and touch SHALL use the same worker state groups and visible-row counts.
- **AND** Policy SHALL follow `data-ui-mode`, not fine-pointer density; tablet desktop mode SHALL use desktop defaults.

#### Scenario: Loaded touch chat starts compact
- **WHEN** a touch conversation has two pending steers, one queued message, two working and four confirmed terminal worker occurrences
- **THEN** its pending and worker summaries are collapsed and show their respective counts
- **AND** no second pinned worker list duplicates the same work

#### Scenario: Desktop new work is reachable without disclosure
- **WHEN** visible Working/Unresolved workers or pending entries first appear in desktop UI mode, including on touch-first hardware explicitly using desktop mode
- **THEN** the corresponding canonical card opens without moving focus
- **AND** finished-only worker hydration stays initially collapsed and touch still starts collapsed

#### Scenario: Desktop manual collapse belongs to its current batch
- **WHEN** the user closes a desktop card and more Working/Unresolved workers or pending entries arrive before its batch empties
- **THEN** the card remains closed, including when repaint precedes the native toggle event
- **AND** settlement leaves its current state alone, while the next batch after empty opens again

#### Scenario: Mode changes and refresh do not create disclosure choices
- **WHEN** a user switches UI modes or conversations, returns, or refresh temporarily clears selection while a batch remains active
- **THEN** each conversation and mode retains its own page-local choice without automatic or delayed-toggle choice leakage
- **AND** temporary null selection does not end the current desktop collapse veto

#### Scenario: Work changes without opening details
- **WHEN** a worker appears or settles, or the conversation rehydrates while its touch details are collapsed
- **THEN** summary counts and outcome/uncertainty wording update without opening the details or moving focus

#### Scenario: Expanded details preserve actions and deliberate state
- **WHEN** the user expands details, changes conversations, returns and receives live updates
- **THEN** the original conversation retains its deliberate disclosure state and existing pending/worker actions
- **AND** another conversation does not inherit that deliberate state

#### Scenario: Replacement and batch risks remain readable while collapsed
- **WHEN** Undo/revert has staged a replacement and paused steers would resume together with the replacement or batch Send
- **THEN** pending counts, the applicable batch action and the full replacement/batch consequence remain readable without expanding details, including while typing
- **AND** no hidden warning is treated as user confirmation

#### Scenario: Settled and uncertain workers remain truthful
- **WHEN** the retained worker set includes a failure, a stopped worker and one unresolved outcome
- **THEN** the confirmed terminal occurrences contribute to Finished with their individual outcomes available in details
- **AND** the unresolved occurrence contributes only to Unresolved, not Finished or successful

#### Scenario: Expanded workers retain the pending overview
- **WHEN** six or more workers and pending messages are expanded on touch or desktop, including while the touch keyboard is open
- **THEN** one bordered canonical worker card contains its header and rows, and a separate compact Pending disclosure follows the card before the composer, without duplicate desktop subagent/background summaries
- **AND** Workers and Pending keep separate bounded content scrollports in every disclosure combination, including replacement warnings and the explicit desktop work sheet; neither header nor the outer dock scrolls
- **AND** summary action identity, composing focus, reading anchors, safe areas and existing transcript budgets are preserved
- **AND** insufficient short bands yield transcript space and prioritize the pane selected by its header or content; both headers remain visible and Pending never appears between the worker header and its rows

#### Scenario: Enlarged question options remain readable beneath date history
- **WHEN** question options intersect a sticky date marker on a 390px touch viewport at 200% root text size
- **THEN** the marker does not paint over the interactive question content and keyboard answering remains available without changing scroll-anchor geometry

#### Scenario: Dismissing finished workers preserves timeline history
- **WHEN** the user dismisses finished workers and reloads the conversation
- **THEN** those overview rows remain hidden without a Restore finished button or replacement menu
- **AND** their retained reports and existing transcript inspection remain reachable in the timeline, without provider history deletion

### Requirement: Desktop work shares measured panel space

Worker and Pending cards SHALL share measured layout capacity, not a scroller, with matching persistent headers and independent content panes. Collapsed cards SHALL retain normal budgets; expanded cards SHALL use measured remaining space and the specified transcript reserve and emergency floor.

#### Scenario: Worker and pending content is scrolled, grows, or collapses within desktop or touch dock space
- **WHEN** worker and pending content is scrolled, grows, or collapses within desktop or touch dock space
- **THEN** Worker and pending cards SHALL share a measured height budget, not a scrollport.
- **AND** Their headers SHALL match in height, padding, typography, custom chevron, border, radius and color.
- **AND** Each header SHALL remain outside its independently scrolling content pane; scrolling either pane SHALL NOT move the other pane's header or scroll offset, the transcript, or the composer.
- **AND** The outer dock SHALL NOT scroll.
- **AND** Long content SHALL share available space and short or collapsed content SHALL yield unused space.
- **AND** With both cards collapsed, desktop's normal budget remains 40% of actual panel height capped at 25rem, reserving the lesser of 12rem or 35% for the transcript; touch retains its normal phone/tablet reading budget and safe insets.

#### Scenario: Either card expands and measured chrome, warnings, composer, and safe areas constrain remaining panel height
- **WHEN** either card expands and measured chrome, warnings, composer, and safe areas constrain remaining panel height
- **THEN** With either card expanded, the dock SHALL use the remaining measured panel height after all in-flow chrome, warnings, composer and safe-area padding, not a fixed viewport height.
- **AND** The preferred transcript reserve SHALL be 20% of that remaining region, bounded to 32–96 CSS pixels.
- **AND** Whole measured headers/actions MAY reduce that reserve, retaining at least the lesser of 16px or 10% of the remaining region where physically possible.
- **AND** The remaining capacity SHALL be available to the cards without forcing short lists to fill it.
- **AND** Both expanded long lists SHALL partition that capacity; a short or collapsed sibling SHALL yield its unused share.
- **AND** Collapsing both SHALL restore the normal reading budget without blank card height or a forced conversation jump.
- **AND** Expanded desktop cards SHALL NOT require Show work when their measured actions fit beside the small conversation strip.

#### Scenario: Expanded pending entries grow while the keyboard is hidden
- **WHEN** the touch composer remains focused without a software keyboard and expanded pending work grows from one to two to five entries beside busy workers
- **THEN** the expanded measured budget supersedes the collapsed hardware-editing cap, making complete entries/actions visible wherever the remaining capacity permits
- **AND** short or collapsed cards return unused height to the transcript

#### Scenario: Measured minima exceed the space there is
- **WHEN** headers, actions and the composer do not physically fit beside the transcript
- **THEN** Physically insufficient space SHALL prioritize a whole actionable row in the explicitly focused/touched pane while retaining both headers and the unobstructed composer.
- **AND** The emergency transcript strip MAY yield to zero to fit those measured minima.
- **AND** If primary chrome, both whole headers and that action still physically exceed the visual band, native vertical outer scrolling SHALL expose the controls without shrinking enlarged type: the touch surface or the explicit desktop overlay region.
- **AND** This physical-minimum exception supersedes the unconditional no-outer-scroll statements above; card bodies SHALL retain independent scrollports and touch SHALL NOT add Show work.
- **AND** The existing explicit desktop Show work fallback MAY cover the chat header but SHALL NOT overlap the composer; its own available region SHALL include Close work and all margins/gaps in its allocation.
- **AND** Disclosure state, keyed controls, focus and independent reading offsets SHALL survive unrelated worker/pending updates.
- **AND** Replacement warnings SHALL reveal once inside the pending pane, never by scrolling the shared dock in fitting geometry.

#### Scenario: Enlarged physical minima exceed the visual band
- **WHEN** 200% text at 390px width has only a 200px visual band and measured chrome, both headers and a whole selected action cannot fit
- **THEN** native vertical surface scrolling exposes both cards and composer actions without reducing text, hiding a header or forcing a touch overlay
- **AND** each card body retains its own scrollport and native header activation selects its actionable body without programmatic focus assistance
- **AND** while this measured exception is active, viewport and foreground resync preserve native surface scrolling and keyboard focus reveal; when it ends, normal zero-offset surface behavior resumes

#### Scenario: Enlarged explicit desktop work owns its budget
- **WHEN** Show work opens with 200% text and twenty workers and pending messages at 1100×700 or 1440×480
- **THEN** its measured region above the composer budgets Close work, both headers and independently scrolling action panes, using outer overlay scrolling only if their physical minima cannot fit

#### Scenario: Independent saturated work cards
- **WHEN** twenty workers and twenty pending messages coexist in any of the four disclosure combinations, including enlarged text
- **THEN** wheel and touch scrolling within either open content pane leave the other pane and transcript offsets unchanged
- **AND** both headers remain fully visible, pending actions can be fully exposed through every clipping ancestor, and Send/Stop remain accessible

#### Scenario: Header taps expose constrained actions without focus assistance
- **WHEN** both panels are expanded in a 230px landscape keyboard band at normal or 200% text and the user activates either header
- **THEN** the selected pane receives enough independent scroll space to fully expose its action targets, without requiring programmatic action focus
- **AND** both headers and composer actions remain visible, worker Stop stays reachable by selecting Workers, and parent Stop/Cancel remains operable

#### Scenario: Pending disclosure scroll remains conversation-local
- **WHEN** a reader scrolls Pending, closes and reopens it, or returns from another conversation
- **THEN** its saved session offset is restored after allocation without replacing keyed controls or changing the sibling or transcript offsets
- **AND** another conversation does not inherit that offset

#### Scenario: Detached worker and pending steer coexist in a short split
- **WHEN** default-split desktop chat has a running turn, one pending steer and one detached worker at 1280×600 or 1280×480
- **THEN** Send and Stop are fully inside the measured panel and center-hit-testable, with the tracks folded to their headers where the panel is short
- **AND** the transcript retains its reserved space, the draft/focus survives resizing, and a subsequent Revert reveals its replacement consequence

#### Scenario: Long history cannot compress actionable work into a sliver
- **WHEN** long history, a live worker and pending input coexist in a short desktop panel
- **THEN** non-empty work reserves at least max(52px, 3.25rem) when feasible, yielding transcript space down to its reserved floor first
- **AND** keyboard navigation can expose the full 44px worker action and its visible focus outline within every clipping ancestor
- **AND** if the measured remaining space cannot fit that minimum, an accessible 44px Show work entry opens a scrollable sheet above the composer, with Close work/Escape restoring the entry while retaining drafts and warnings

### Requirement: The conversation timeline marks the day its content happened

Parent and subagent timelines SHALL show sticky reader-local day separators from provider timestamps, handling unknown and future times safely. Separators SHALL remain distinct from timeline items, avoid obscuring content, and relabel at midnight without new activity.

#### Scenario: Live or replayed content crosses reader-local days, the reader scrolls or navigates, or local midnight passes
- **WHEN** live or replayed content crosses reader-local days, the reader scrolls or navigates, or local midnight passes
- **THEN** For every agent's conversations, the timeline — the main transcript and a subagent drill-down alike — SHALL place a day separator at the start of each run of content that happened on one local calendar day of the reader, including the first day shown.
- **AND** Content with no known time — none reported, or a placeholder time before the year 2001 — SHALL be treated as belonging to the day of the content before it and SHALL NOT start a separator.
- **AND** Content whose reported time is later than the reader's clock SHALL be treated as happening now, so that no separator names a day after the reader's current day.
- **AND** A separator SHALL read "Today" or "Yesterday" for those days, and otherwise the short weekday and the ISO date (`YYYY-MM-DD`), such as "Sun 2026-09-20"; days SHALL be those of the reader's time zone, and only the weekday name MAY follow the reader's locale.
- **AND** Replayed or paged-in history SHALL be separated by the same rule as live content, from the times each agent reports for it.

#### Scenario: A day's pinned label leaves conversation content reachable
- **GIVEN** the timeline contains reader-local day separators
- **WHEN** the reader scrolls through a day or navigates to content within it
- **THEN** While the reader scrolls through a day's content, that day's separator SHALL remain visible at the top of the transcript until the next day's separator replaces it.
- **AND** The pinned separator SHALL be an opaque strip that meets the header and ends in a line across the whole transcript, so that no line of text runs behind or beside its label, and at most one day's label SHALL be visible at the top at a time.
- **AND** Content scrolled to — by prompt navigation, by revealing an item, or by find — SHALL come to rest below the pinned separator rather than under it, and a separator that is not pinned SHALL NOT cover any part of the content before it.
- **AND** Separators SHALL NOT be treated as timeline items: they SHALL NOT participate in scroll anchoring, activity grouping, item actions, or find matches.

#### Scenario: Existing day labels roll over without another message
- **WHEN** the reader's local calendar day changes with a conversation still shown
- **THEN** the existing separators SHALL be relabelled without waiting for new content

#### Scenario: Messages on different days are separated
- **WHEN** a conversation has messages from two days ago, yesterday, and today
- **THEN** the timeline shows a separator with the short weekday and ISO date, such as "Wed 2026-09-23", before the first of the oldest day's content
- **AND** a "Yesterday" separator before yesterday's first content
- **AND** a "Today" separator before today's first content

#### Scenario: A single-day conversation from the past states its day
- **WHEN** the reader reopens a conversation whose content all happened on one earlier day
- **THEN** one separator naming that day appears above its first content

#### Scenario: Replayed history is dated
- **WHEN** the reader opens a Claude Code or OpenCode conversation whose history is read back from the agent's stored transcript
- **THEN** its day separators reflect the times the agent recorded for that content, not the time it was read

#### Scenario: The day stays visible while scrolling back
- **WHEN** the reader scrolls up through a long day of content so that its separator has scrolled out of view
- **THEN** that day's separator remains visible at the top of the transcript
- **AND** it is replaced by the earlier day's separator once the reader scrolls past that day's boundary

#### Scenario: Only the day label covers the transcript
- **WHEN** a day's separator is pinned at the top of the transcript while the reader scrolls through that day
- **THEN** the transcript ends at the strip's lower edge, with no text visible around the label
- **AND** when the next day's separator reaches the top, only one day's label is visible, never one behind the other

#### Scenario: Expanded pending work leaves the transcript a few lines
- **WHEN** the reader expands the pending-work dock in touch mode over a conversation with day separators
- **THEN** the separators scroll with their content instead of staying pinned, so the messages and their actions stay reachable in the remaining space

#### Scenario: Separators follow the reader's time zone
- **WHEN** two messages were sent at 23:50 and 00:10 in the reader's time zone
- **THEN** a day separator appears between them, regardless of the agent's or server's time zone

#### Scenario: A time slightly ahead of the reader's clock is today
- **WHEN** it is 23:59 for the reader and a message arrives stamped 00:01 of the next day by an agent whose clock runs ahead
- **THEN** the message appears under the "Today" separator
- **AND** no separator names the next day

#### Scenario: Scrolled-to content is not hidden under the pinned day
- **WHEN** the reader jumps to a prompt, or find reveals a match, inside a day whose separator is pinned at the top of the transcript
- **THEN** the prompt or the match comes to rest below the pinned separator

#### Scenario: Find does not match day separators
- **WHEN** the reader searches the conversation for "Today" or "Yesterday"
- **THEN** only occurrences in the conversation's content are counted, not the separators' labels
- **AND** a separator relabelled at midnight does not change the count of an open search

#### Scenario: Labels roll over at midnight
- **WHEN** a conversation stays open across the reader's local midnight
- **THEN** the separator that read "Today" reads "Yesterday" and the one that read "Yesterday" reads the short weekday and ISO date, without new content arriving

#### Scenario: Separators do not disturb reading position
- **WHEN** a new day's first content arrives while the reader is paused above the end of the timeline
- **THEN** the reader's anchored position is preserved as for any other appended content

### Requirement: Routine Chat status is compact and accessible
Chat SHALL represent routine composer states in a fixed-size status region, except when the transcript already marks the stopped reply. Each state SHALL have a programmatic name and a non-colour-only visual distinction. Active-state motion MUST stop when the user prefers reduced motion. Significant transitions SHALL be announced without announcing elapsed-time ticks, and elapsed working time SHALL remain available outside the fixed visible footprint.

#### Scenario: Assistive technology receives the current state
- **WHEN** the routine status changes without variable-width visible text
- **THEN** the current state has an accessible name
- **AND** significant transitions are announced without repeating every streaming update

#### Scenario: Rest and a stopped reply do not look like success
- **WHEN** the conversation is at rest
- **THEN** the status region keeps its place and shows no mark
- **WHEN** the last reply was stopped and the transcript has no stop marker
- **THEN** the region shows a mark of its own and its accessible name is "Stopped"
- **WHEN** the transcript shows the stop marker
- **THEN** the composer hides the region and reserves no space for it

#### Scenario: Reduced motion removes continuous animation
- **WHEN** the user prefers reduced motion and Chat is working
- **THEN** the state remains visually distinguishable
- **AND** no continuous status animation runs

### Requirement: Completed assistant content has scoped copy actions

Completed assistant code blocks SHALL offer safe, accessible, code-only copying without whole-answer copy actions. Feedback and clipboard failure SHALL preserve geometry and content and MUST NOT produce uncaught errors.

#### Scenario: A completed assistant message contains a fenced code block
- **WHEN** a completed assistant message contains a fenced code block
- **THEN** Each fenced code block inside completed assistant content SHALL offer an accessible copy action that writes only the code content with its source line breaks, excluding syntax markup, fence delimiters, controls, and the parser-synthesized trailing newline.
- **AND** Completed assistant messages MUST NOT present a whole-answer copy action.

#### Scenario: A keyboard or coarse-pointer reader copies code and clipboard access succeeds or fails
- **WHEN** a keyboard or coarse-pointer reader copies code and clipboard access succeeds or fails
- **THEN** Code-block copy controls SHALL be keyboard operable and directly reachable on coarse-pointer devices.
- **AND** Success and failure feedback SHALL be perceivable without resizing the message, code block, or composer.
- **AND** Clipboard failure MUST leave conversation content unchanged and MUST NOT produce an uncaught error.

#### Scenario: Copy a completed assistant answer
- **WHEN** the user views a completed assistant message containing prose or fenced code
- **THEN** the message does not present an action to copy the whole answer
- **AND** each completed fenced code block retains its own scoped copy action

#### Scenario: Copy one fenced code block
- **WHEN** the user activates copy for a fenced code block in completed assistant content or uncaptured Markdown surfaces such as side-reader answers, request plans, or subagent results
- **THEN** the clipboard receives only that block's code with its internal line breaks preserved and the single parser-synthesized trailing newline omitted
- **AND** syntax markup, fences, and control labels are excluded
- **AND** captured inline SVG visual source copies remain byte-exact

#### Scenario: Streaming answer is not presented as complete
- **WHEN** an assistant message is still streaming
- **THEN** it does not present a whole-message copy action
- **AND** completing the message does not add a whole-message copy action

#### Scenario: Touch copy does not depend on hover
- **WHEN** a coarse-pointer user views a fenced code block in completed assistant content
- **THEN** its code-copy action is reachable by tap
- **AND** no hover state is required to reveal it

#### Scenario: The copy action covers no code
- **WHEN** a code block shows its Wrap and Copy actions, at any width and with any pointer
- **THEN** they lie at the right end of a row of their own above the first line, so no character is covered
- **AND** that row is there from the block's first streamed line, so neither a growing line nor completing the reply moves the code

#### Scenario: Copy feedback preserves geometry
- **WHEN** a code-block copy succeeds or fails
- **THEN** Chat reports the outcome accessibly
- **AND** the message, code block, composer, and surrounding timeline retain their dimensions

#### Scenario: Clipboard failure is contained
- **WHEN** clipboard access is unavailable or rejects the write
- **THEN** conversation content remains unchanged
- **AND** Chat reports failure without an uncaught error

### Requirement: Background work is a distinct conversation state

Subagent worker rows SHALL report truthful latest execution model and effort, cumulative tokens, and authoritative cumulative child-session USD cost. Missing values SHALL remain unreported, aliases MUST NOT duplicate receipt spend, and existing recovery SHALL refresh metadata without per-render polling.

#### Scenario: Worker execution metadata or authoritative child-session totals arrive, change, or are recovered
- **WHEN** worker execution metadata or authoritative child-session totals arrive, change, or are recovered
- **THEN** Subagent worker rows on desktop and touch SHALL show the latest child-execution model and reasoning effort together, cumulative tokens, and cumulative child-session cost in source-reported USD.
- **AND** Effort SHALL come only from assistant execution metadata, never the parent/configured selection or model-name inference.
- **AND** A newer execution without effort SHALL clear the older effort.
- **AND** Execution reports SHALL NOT claim independent downstream-provider confirmation.
- **AND** Cost SHALL use authoritative cumulative session snapshots, including compaction and reverted spend, exclude parent/descendant spend, and repeat one session snapshot across aliases/reused-child occurrences without adding those snapshots to receipts.
- **AND** An unreported model, effort, usage or cost SHALL leave its cell empty and SHALL say "not reported" in its accessible description; reported zero SHALL remain zero.
- **AND** Shell work SHALL NOT claim subagent effort or session cost.
- **AND** Sub-cent costs SHALL retain useful precision.
- **AND** Existing child-history recovery/inspection reads SHALL refresh this metadata without adding per-render history polling.
- **AND** Wide desktop rows SHALL remain aligned single lines; touch SHALL retain 44px Stop targets and use minimal metadata wrapping on very narrow screens without hiding tokens/model.

#### Scenario: Latest effort and cumulative session cost remain truthful
- **WHEN** a child runs high then medium and produces multiple priced assistant calls
- **THEN** medium is shown with the latest model and cost uses the authoritative cumulative session snapshot
- **AND** a later model lacking effort clears medium rather than inheriting it
- **AND** missing cost shows not reported while explicit reported zero shows zero
- **AND** history recovery/inspection retains the same model/effort and cost semantics

#### Scenario: Latest execution changes effort or model
- **WHEN** a child runs high then medium, followed by another model with no reported effort
- **THEN** its row shows medium after the second execution and not-reported effort with the new model after the third
- **AND** the parent's configured effort never substitutes for missing child effort

#### Scenario: Session cost is not a partial message sum or duplicated task cost
- **WHEN** native cumulative session totals arrive, including compaction and reverted spend
- **THEN** each snapshot replaces the prior total rather than adding to it
- **AND** launcher aliases/repeated child occurrences do not add another cost to receipts
- **AND** a provider without an authoritative aggregate remains not reported even when message prices are available, while explicit reported zero remains zero

#### Scenario: An agent can run work in the background
- **WHEN** an agent declares that it can run work in the background and tasks are live
- **THEN** Chat SHALL present them as a state of the conversation distinct from working and idle, and the composer status SHALL name how many tasks run
- **AND** a list SHALL name each task with its description and progress where reported, and each confirmed running and controllable task SHALL offer a stop action
- **AND** a settled task SHALL appear in the timeline as a row with its outcome and summary
- **AND** the state SHALL be populated when an existing conversation with live background work is opened, and SHALL clear when the agent authoritatively reports no live tasks
- **AND** an agent that does not declare the capability SHALL show none of it

#### Scenario: Background tasks run beside a turn, alone, or unconfirmed
- **WHEN** background tasks run beside a foreground turn, or alone, or their current state cannot be established
- **THEN** they SHALL remain visible beside a foreground turn, subject to the compact touch visibility rules in "Background inspection and controls remain accessible and workspace-confined"
- **AND** when only background work remains, the parent composer SHALL remain usable without requiring those workers to finish
- **AND** if recovery cannot establish current task state, Chat SHALL distinguish last-known state from current evidence, show that status is unavailable, and withhold controls whose target cannot be verified
- **AND** missing or failed reads alone MUST NOT be reported as successful completion or cancellation, and a later successful reconciliation SHALL clear the uncertainty

#### Scenario: Background tasks are listed while they run
- **WHEN** a conversation's agent reports one or more live background tasks
- **THEN** the composer status names the count
- **AND** each confirmed running and controllable task is listed with a stop action

#### Scenario: A settled task lands in the timeline
- **WHEN** a background task completes, fails, or is stopped
- **THEN** a timeline row records the outcome and the agent's summary
- **AND** the task leaves the live list

#### Scenario: A reopened conversation shows its live work
- **WHEN** the user opens a conversation whose agent still reports live background tasks
- **THEN** the background-work state is shown from that report

#### Scenario: Foreground and background coexist
- **WHEN** the parent is generating a response while two detached workers run
- **THEN** the parent reads as working and both workers remain listed
- **AND** when the parent ends, its background-work summary still names two live workers and its composer accepts new input

#### Scenario: Recovery cannot establish liveness
- **WHEN** a previously running task cannot be reconciled because provider reads fail or evidence is incomplete
- **THEN** Chat labels its state as unavailable rather than asserting a terminal outcome
- **AND** it preserves inspectable known content and offers recovery feedback without an unverified stop action

### Requirement: Desktop presents Preview and Chat as a persistent split

Desktop SHALL present a persistent Preview/Chat split with a draggable, fractionally persisted divider and a reopen strip for collapsed Chat. Opening Chat SHALL always show it; narrow viewports SHALL preserve the open preference. Chat state MUST NOT change terminal docking or sizing.

#### Scenario: Desktop Chat renders and changes state independently of terminal visibility
- **WHEN** the desktop work area is rendered or Chat is resized, collapsed, reopened, or auto-collapsed, regardless of whether the terminal is visible or docked
- **THEN** In desktop mode the work area SHALL present Preview and Chat side by side with a draggable divider between them; Chat SHALL NOT be movable or dockable.
- **AND** The split position SHALL be persisted as a fraction of the work-area width so window resizing preserves the proportion, and it SHALL be restored across reloads.
- **AND** A collapsed Chat SHALL render as a slim strip at the work area's right edge carrying a visible reopen affordance, and expanding SHALL restore the retained fraction.
- **AND** When the work area becomes too narrow to present both surfaces at their minimum usable widths, even with the sidebar's room, Chat SHALL auto-collapse with its open preference preserved and SHALL be restored when the viewport grows.
- **AND** Chat panel state MUST NOT alter the terminal's dock, sizing, visibility, or persistence behavior: a bottom-docked terminal SHALL span beneath both Preview and Chat, and a right-docked terminal SHALL keep the work area's right edge, with Chat between Preview and the terminal.

#### Scenario: Split proportion survives reload and resize
- **WHEN** a desktop user drags the divider to a new position, resizes the
  window, and reloads the page
- **THEN** Preview and Chat retain their fractional share of the work area
  throughout, subject to each surface's minimum width

#### Scenario: Collapsed panel reopens at its prior share
- **WHEN** the user collapses Chat and later activates the strip's reopen
  affordance
- **THEN** Chat expands to the fraction it had before collapsing

#### Scenario: The divider is dragged beside long content
- **WHEN** the divider is dragged with a long diff in Preview or a long conversation in Chat
- **THEN** Chat takes at most one new width per frame, without restyling content that does not change size
- **AND** the split position is stored when the divider is released

#### Scenario: A collapsed Chat shows the strip alone
- **WHEN** Chat is collapsed by its control, by a reload or by a window that became too small, at any height
- **THEN** the strip fills the panel, nothing else of Chat shows beside it, and a press anywhere on it opens Chat

#### Scenario: Narrow viewport yields to Preview
- **WHEN** the viewport shrinks below the width needed for both surfaces with
  the sidebar out of the way, and later grows past it again
- **THEN** Chat auto-collapses while Preview remains usable
- **AND** Chat reopens automatically because the open preference was preserved

#### Scenario: Right-docked terminal keeps the right edge
- **WHEN** the terminal is docked right and Chat is open
- **THEN** the terminal occupies the work area's right edge exactly as it does
  with Chat collapsed
- **AND** Chat sits between Preview and the terminal

#### Scenario: Revealing chat content expands a collapsed panel
- **WHEN** an action that presents Chat content (such as find-in-chat) targets
  a collapsed panel
- **THEN** the panel expands to its retained fraction rather than acting on an
  invisible surface

#### Scenario: Opening Chat makes room
- **WHEN** the user opens Chat and the work area is under a comfortable width for the split while the sidebar takes a column
- **THEN** the sidebar yields its column and Chat opens beside Preview

#### Scenario: Opening Chat where no split fits
- **WHEN** the user opens Chat in a work area too narrow for both surfaces
- **THEN** Chat covers Preview until it is collapsed, or until something is opened in Preview
- **AND** the stored open preference for wider windows is unchanged

#### Scenario: Focus after opening and collapsing
- **WHEN** the user collapses Chat with its control
- **THEN** focus moves to the reopen strip
- **AND** activating the strip moves focus into Chat

### Requirement: Timeline position remains stable under streaming and navigation

Chat timelines and shell viewports SHALL preserve reading anchors and independent follow intent through streaming, navigation, layout, and command lifecycle changes. Latest controls SHALL resume stable following; manual upward scrolling SHALL immediately pause it without moving unrelated views.

#### Scenario: Content streams, older history is prepended, activity expands, or a conversation opens
- **WHEN** the reader scrolls, submits a message, receives streaming content, prepends older history, expands activity, opens or navigates between conversation and task views, or reloads the client
- **THEN** The Chat timeline SHALL follow the latest content until the reader deliberately scrolls upward.
- **AND** Following SHALL resume when deliberate downward reader movement returns within 48 CSS pixels of the bottom, including the boundary, or the reader activates the accessible latest-content affordance.
- **AND** Once following is paused, streaming, tool updates, image or code layout, and activity expansion MUST NOT steal the reading position; the latest-content affordance SHALL indicate unseen updates and return to the end.
- **AND** Prepending older history SHALL preserve the same visible content and offset.
- **AND** During a client session, each conversation and task view SHALL retain its own reading anchor and follow state across navigation: paused views restore their reading position, following views catch up to latest, and first-time views open at latest, or at the title of a request that waits there.
- **AND** Existing client-local restoration across reloads remains supported where possible.

#### Scenario: The reader scrolls a shell viewport upward, returns to its bottom, or activates latest output
- **WHEN** a shell viewport first shows or receives output, the reader scrolls it upward, returns to its bottom, or activates latest output
- **THEN** Each shell viewport SHALL have a follow state independent of the outer timeline and other shell items.
- **AND** It SHALL initially follow the bottom.
- **AND** Any upward reader scroll SHALL stop following, including a movement smaller than a near-bottom threshold.
- **AND** Returning to the bottom or activating the viewport's accessible latest-output control SHALL resume following.
- **AND** Incoming output while following SHALL keep the bottom visible without resetting the horizontal offset.
- **AND** While following is paused, incoming output SHALL preserve the visible rendered content and its vertical offset, and the latest-output control SHALL indicate unseen output.

#### Scenario: Shell output or layout changes, its presentation changes, or its command completes or fails
- **WHEN** shell output or layout changes, its presentation changes, or its command completes or fails
- **THEN** Output updates, layout resize, inline height adjustment, Pop out, Maximize, Restore size, Return to chat, changes between desktop and touch presentation, and completion or failure SHALL preserve the shell item's horizontal position, vertical reading anchor, chosen inline height, and follow state.
- **AND** Position and applied size SHALL be clamped only where the available content or layout cannot accommodate them.
- **AND** A layout change that clamps position to the bottom MUST NOT itself resume paused following.
- **AND** Resizing or popping out shell output SHALL preserve the outer timeline's reading anchor, and returning inline SHALL preserve its current reading anchor, including any deliberate outer scrolling while the nonmodal window was open.
- **AND** Shell scrolling and its latest-output control MUST NOT independently move the outer timeline to its end.
- **AND** Long shell output SHALL preserve long-chat responsiveness, text selection, copying, and find over available rendered output.

#### Scenario: Parent or child timelines or shell viewports follow append-only streaming or latest-control movement
- **WHEN** parent or child timelines or shell viewports follow incoming content or latest-control movement, initially present or restore a reading position, resize, change motion preference, or receive manual upward input
- **THEN** Following SHALL be smooth and stable in both parent and child outer timelines and in each shell output viewport, whether inline or popped out.
- **AND** Brief catch-up behind incoming content is permitted; repeated updates MUST NOT restart native smooth scrolling or introduce competing position writers.
- **AND** While following during passive append-only updates, automatic movement MUST NOT alternate upward and downward when the scroll extent is not shrinking.
- **AND** In controlled regression fixtures, following SHALL settle within 300ms after the final layout update.
- **AND** The reduced-motion preference SHALL disable follow animation.
- **AND** Initial presentation and reading-position restoration SHALL place content directly rather than animate from an unrelated position.
- **AND** Activating the relevant latest-content or latest-output control during streaming SHALL settle at the current bottom and continue following without oscillation between smooth movement and snapping.
- **AND** Any upward manual scroll SHALL interrupt automatic movement immediately and pause following, even during movement initiated by a latest control.
- **AND** Resize effects and programmatic scroll echoes MUST NOT change the reader's follow intent.
- **AND** When the timeline itself is resized, by the split view, a panel or a rotation, a following reader SHALL see its end at once rather than an eased catch-up.
- **AND** A shrinking layout or content extent MAY cause a legitimate position clamp without being treated as follow jitter or resuming paused following.

#### Scenario: Paused reading or activated controls encounter layout changes
- **WHEN** following is paused and layout changes elsewhere, or the reader explicitly activates an expanding or collapsing control
- **THEN** while following is paused, layout changes elsewhere SHALL preserve the unchanged visible reading anchor within a 2px tolerance in controlled regression fixtures, rather than merely preserving a raw scroll offset
- **AND** explicitly activated expanding or collapsing controls SHALL remain stable and visible where the available viewport permits

#### Scenario: Already loaded ordinary assistant text enters a reading viewport
- **WHEN** already loaded ordinary assistant text enters a parent or child reading viewport, the reader scrolls, or subsequent unseen output arrives
- **THEN** that text SHALL retain real layout geometry rather than skipped-body placeholder heights
- **AND** this SHALL NOT require fetching additional history, materializing closed tool bodies, or changing independent shell scrolling
- **AND** deferred activity SHALL retain its existing presentation policy
- **AND** scrolling and subsequent unseen output SHALL preserve the same visible word and paused follow intent

#### Scenario: Loaded text remains ready and anchored during history reading

- **GIVEN** a long parent or child timeline whose ordinary assistant message bodies are already loaded
- **WHEN** the reader scrolls upward and then pauses
- **THEN** those message bodies are browser-layout-ready as they occupy the viewport
- **AND** the same visible word retains its offset within 2px through settling and later unseen output
- **AND** preparation does not countersteer toward later text or resume following
- **AND** closed tools remain deferred and their shell viewports keep independent scrolling

#### Scenario: Active reader follows streaming output
- **WHEN** the user is at the end of the timeline as assistant content streams
- **THEN** new content remains visible without repeated manual scrolling

#### Scenario: Fresh loaded text keeps its initial bottom placement
- **GIVEN** a parent or child view opens without a saved reading anchor
- **WHEN** its loaded transcript is first rendered
- **THEN** initial instant placement occurs after the rendering layout boundary and remains at the bottom through subsequent layout
- **AND** a snapshot replacement before placement retains the owed instant placement using the replacement's current geometry rather than animating from an unrelated position
- **AND** upward reader input before placement cancels that automatic movement and later output preserves the chosen reading position
- **AND** hiding or leaving the view prevents stale placement callbacks
- **AND** hiding retains the owed instant placement for the same view, which uses current geometry when shown again, while leaving the view or newer reader input clears it
- **AND** saved reading-anchor restoration and ordinary updates retain their existing atomic correction behavior

#### Scenario: A message sent while reading back is shown
- **GIVEN** following is paused above the end of the conversation
- **WHEN** the reader sends a message that joins the transcript at once
- **THEN** the transcript shows that message and follows the reply
- **WHEN** the message is held for later instead
- **THEN** it shows among the pending messages, and the reading position stays

#### Scenario: Reading older content is not interrupted
- **WHEN** the user scrolls above the end while content continues streaming
- **THEN** their visible content remains anchored
- **AND** an affordance reports and navigates to unseen latest content

#### Scenario: Any upward scroll leaves the end
- **WHEN** the user scrolls upward by less than the near-end distance while content continues streaming
- **THEN** the timeline is no longer pinned and the next update does not return it to the end

#### Scenario: Downward arrival within 48px resumes timeline following
- **GIVEN** following is paused in a parent or child outer timeline
- **WHEN** deliberate downward reader movement reaches a bottom gap of 48 CSS pixels or less
- **THEN** following resumes, including arrival exactly at 48px
- **AND** subsequent content follows without requiring actual-bottom arrival or a Latest activation
- **AND** deliberate downward movement that leaves a gap greater than 48px keeps following paused
- **AND** upward input inside the band still pauses immediately

#### Scenario: Near-bottom restoration and layout do not impersonate arrival
- **WHEN** a paused parent or child timeline is restored, corrected or clamped into the 48px band, or a scroll event reports no actual movement
- **THEN** following remains paused until deliberate downward reader arrival or activation of Latest
- **AND** repeated programmatic echoes do not change that intent

#### Scenario: Fractional downward arrival can resume following
- **GIVEN** a paused parent or child timeline near the resumption boundary
- **WHEN** actual downward reader movement of less than one CSS pixel enters the 48px band
- **THEN** following resumes without confusing the fractional arrival with a no-movement event or a correction echo
- **AND** the restored tolerance does not cause idle rounding of native bottom settling

#### Scenario: Sending preserves a paused reader's position
- **WHEN** the user submits a message while scrolled above the end and it does not join the transcript at once, because it waits in the queue
- **THEN** the same visible content remains anchored and following remains paused
- **AND** the waiting message and the reply in progress do not pull the reader to the end
- **AND** deliberate downward arrival within 48px of the bottom or activating the latest-content affordance resumes following

#### Scenario: The reader sends a message from the end
- **WHEN** the reader sends a message while following, and the send, the keyboard, a notice or the message field changes the transcript's height
- **THEN** the view follows the message and the whole reply that streams after it
- **AND** a position the browser clamps because of that change is not taken for the reader scrolling up

#### Scenario: The transcript is not at its end
- **WHEN** the transcript is above its end, by scrolling, after a restored position or because content arrived
- **THEN** "Latest" shows in a slim strip of its own along the transcript's lower edge, where it covers no text, no answer row of a waiting request and none of the buttons beside the user's messages
- **AND** a wheel turned over that strip still scrolls the transcript
- **AND** it stands in the middle of the strip, or at its end while the count of waiting requests stands beside it
- **AND** it stands out more while there is content the reader has not seen, and carries a dot while the reply is still being written; its accessible name says which
- **AND** it goes at the end, and showing or hiding it moves no content

#### Scenario: A request waits at the end of the conversation
- **WHEN** Chat follows the latest content, also right after opening, and the active request with those waiting behind it is taller than the transcript's visible part
- **THEN** the transcript shows the active request from its title instead of the end, and answering it brings up the next one in the same way
- **AND** a reader who scrolls on from there is not pulled back
- **AND** "Latest" and its strip stay away while that request is in view and nothing but requests follows it

#### Scenario: Loading older history preserves the viewport
- **WHEN** the user requests an older history page at the top of the loaded timeline
- **THEN** the previously visible first item remains at the same visual offset after insertion

#### Scenario: Expanding activity does not cause an unrelated jump
- **WHEN** the user expands or collapses a tool entry away from the timeline end
- **THEN** the chosen entry remains anchored in the viewport
- **AND** while following is paused, the activated row stays anchored through already-queued passive corrections, transcript renders, scroll echoes and same-view snapshot refreshes
- **AND** a disclosure opened or toggled by rendering rather than by reader activation does not take that priority

#### Scenario: Keyboard and accessibility focus remain navigable
- **WHEN** keyboard or accessibility navigation reveals a control outside the paused viewport
- **THEN** the control remains visible
- **AND** an ordinary timeline correction does not undo the requested navigation
- **AND** a focused button alone is not treated as a temporary shell handoff
- **AND** jumping to a pending request disclosure focuses its summary so keyboard navigation reaches the request's controls

#### Scenario: Collapsed activity does not steal the reading anchor
- **WHEN** a paused reader views a message after a collapsed activity group and the viewport width changes
- **THEN** unchanged visible text retains its reading position
- **AND** hidden activity descendants are excluded from reading anchors even if the browser reports placeholder layout boxes
- **AND** the collapsed group's visible summary remains available as an anchor

#### Scenario: Appending text during rewrap preserves an unchanged visible word
- **WHEN** a paragraph appends text while viewport width changes and a paused reader's visible word remains unchanged
- **THEN** the same visible word retains its offset within 2px in controlled regression fixtures
- **AND** changed text elsewhere in that paragraph does not itself discard the reading position or resume following

#### Scenario: History gestures avoid redundant anchor work
- **WHEN** a paused reader scrolls through loaded conversation history
- **THEN** each native scroll event performs at most one semantic reading-anchor measurement
- **AND** continuous upward touch movement does not repeat the same pause-intent capture without new work
- **AND** actual native movement, renewed gestures, direction changes and layout corrections still capture fresh intent where needed
- **AND** upward input interrupts a new latest-content request immediately

#### Scenario: History geometry avoids measuring every loaded row
- **WHEN** browser hit testing can resolve the viewport's reading row
- **THEN** semantic geometry measures the viewport row, retained row and explicitly activated row rather than all loaded history
- **AND** offscreen retained and explicitly activated rows remain available for anchoring
- **AND** unavailable or unusable hit testing falls back without discarding the reading anchor
- **AND** ordinary controlled row-lookup fixtures use at most four item-rectangle reads and twelve point queries per semantic measurement, with correctness fallback assessed separately

#### Scenario: Manual arrival settles at the native bottom
- **WHEN** a manual flick reaches the newest message with elastic overscroll or subpixel settling
- **THEN** idle follow frames do not clamp or round that native motion
- **AND** elastic rebound alone does not pause following
- **AND** deliberate upward input still pauses immediately
- **AND** subsequent appended content follows normally

#### Scenario: Newer input outranks pending snapshot placement
- **GIVEN** a parent or child snapshot is installed but its first render has not occurred
- **WHEN** the reader deliberately scrolls upward or activates Latest before that render
- **THEN** the newer paused reading position or explicit following choice survives first render and later updates
- **AND** the pending navigation restore or initial latest placement does not overwrite that intent

#### Scenario: Navigation retains intent beneath temporary answer positioning
- **GIVEN** a parent or child view temporarily positions a focused answer field
- **WHEN** the reader leaves and later reopens that view
- **THEN** the view restores its durable reading position and follow intent rather than persisting the temporary answer-field position
- **AND** header Back and browser Back preserve the same intent

#### Scenario: Departure before a loading transcript arrives preserves saved intent
- **GIVEN** a view has a saved reading position and its reopened transcript is still loading
- **WHEN** the surface changes layout and the reader leaves before the snapshot arrives
- **THEN** the next reopening retains the saved reading position rather than replacing it with empty or outgoing geometry
- **AND** a newer deliberate paused or following choice supersedes that saved intent

#### Scenario: Loading child restoration survives visibility and layout changes
- **GIVEN** a child transcript snapshot is still loading
- **WHEN** Chat is hidden and reopened, or the empty child surface changes size, before that snapshot arrives
- **THEN** the loading presentation does not consume the pending saved reading position or first-time latest placement
- **AND** layout-only callbacks do not impersonate newer reader input
- **AND** once content arrives, a paused child restores its saved visible anchor while a first-time child places directly at latest
- **AND** the outer timeline retains its independent reading position

#### Scenario: A question arrives while the reader follows or reads earlier content
- **WHEN** a pending question arrives through the live conversation stream in a parent or child view
- **THEN** an already-following reader continues to follow the newly rendered content
- **AND** a paused reader retains the same visible reading anchor within 2px in controlled regression fixtures
- **AND** paused following stays paused and its latest-content affordance remains available for unseen content

#### Scenario: Shell output initially follows independently
- **WHEN** a shell viewport first shows output and further output arrives
- **THEN** it shows the bottom of its scrollback
- **AND** an outer timeline scrolled away from its end retains its reading anchor

#### Scenario: Any upward shell scroll pauses following
- **WHEN** the reader scrolls a shell viewport upward even by less than a near-bottom threshold and more output arrives
- **THEN** the viewport preserves the reader's visible content and vertical offset instead of returning to the bottom
- **AND** its latest-output control indicates unseen output
- **AND** other shell viewports and the outer timeline retain their own follow state

#### Scenario: Returning to latest output resumes following
- **WHEN** the reader scrolls a paused shell viewport back to the bottom or activates its latest-output control
- **THEN** that viewport resumes following incoming output
- **AND** it preserves its horizontal offset and does not jump the outer timeline to its end

#### Scenario: Reading position survives output and layout changes
- **WHEN** the reader has paused shell following and scrolled horizontally, and the output updates, the layout resizes, the inline height changes, the viewport is popped out, maximized, restored to floating size, returned inline, changes between desktop and touch presentation, or the command completes or fails
- **THEN** the same rendered content remains at the same vertical offset and the horizontal offset is preserved wherever the content and layout permit
- **AND** the chosen inline height is retained with its applied size clamped to the available layout
- **AND** following remains paused even if clamping places the viewport at the bottom

#### Scenario: Diagonal shell reading retains horizontal progress
- **WHEN** downward and rightward native reader movement occurs together while shell output is following
- **THEN** the next follow correction and subsequent output preserve the new horizontal offset within available bounds, including when a height change coincides with that movement
- **AND** the shell and outer timeline retain their independent follow intent

#### Scenario: Following survives resize and completion
- **WHEN** a shell viewport is following and is resized, popped out, maximized, restored to floating size, returned inline, changes between desktop and touch presentation, or receives completion or failure
- **THEN** it remains at the bottom with following active
- **AND** its horizontal offset and chosen inline height are retained within available bounds

#### Scenario: Long scrollback remains usable
- **WHEN** a long conversation contains shell output spanning many viewport heights and further output streams
- **THEN** scrolling, resizing, and conversation controls remain responsive
- **AND** available rendered output remains selectable, copyable, and reachable through find in inline, floating, maximized, and touch full-area views
- **AND** streaming does not clear an existing selection in unchanged output or steal the outer reading anchor

#### Scenario: Passive following does not jitter during append
- **WHEN** a parent outer timeline, child outer timeline, or shell output viewport is following during passive append-only streaming and its scroll extent is not shrinking
- **THEN** automatic scrolling keeps the latest content visible without alternating upward and downward movement
- **AND** the same behavior applies to inline, floating, maximized, and touch full-area shell output

#### Scenario: Latest settles at the bottom during streaming
- **WHEN** the reader activates the latest control in a parent outer timeline, child outer timeline, or shell output viewport while content continues appending
- **THEN** the view settles at the current bottom and follows subsequent appends
- **AND** it does not oscillate between smooth movement and snapping

#### Scenario: Manual upward scrolling interrupts automatic movement
- **WHEN** the reader scrolls upward in a parent outer timeline, child outer timeline, or shell output viewport during automatic following or movement initiated by its latest control
- **THEN** automatic movement stops immediately and following pauses, even for movement smaller than the near-bottom threshold
- **AND** subsequent appends preserve the reader's position rather than completing the interrupted movement

#### Scenario: Resize and programmatic echoes preserve follow intent
- **WHEN** resize effects or scroll events caused by automatic movement occur in a parent outer timeline, child outer timeline, or shell output viewport
- **THEN** they do not change whether the reader has chosen to follow
- **AND** a legitimate position clamp after layout or content shrink is allowed
- **AND** clamping a paused view to the bottom does not resume following

#### Scenario: Automatic correction has one frame owner
- **WHEN** streaming, resize and a control reveal request automatic vertical correction in the same frame
- **THEN** each scrollport receives at most one automatic vertical position write in that animation frame in controlled regression fixtures
- **AND** upward reader input can cancel queued and in-flight movement

### Requirement: Conversation configuration follows the conversation

The Chat API SHALL expose effective model, mode and reasoning variant when determinable by the agent. Known configuration SHALL follow the conversation across clients/restarts without browser-storage authority. Absent fields mean unknown/not explicitly selected; the surface MUST NOT invent first-option/default selections. Unstaged prompts SHALL preserve effective configuration. Clients MAY stage offered choices locally; acceptance SHALL publish shared effective state and update unstaged clients.

#### Scenario: Known configuration is exposed on any conversation read
- **WHEN** an authenticated client reads a conversation, including after a workspace restart or on another client
- **THEN** The normalized Chat API SHALL expose the effective model, mode, and reasoning variant of a conversation when the agent can determine them.
- **AND** This configuration SHALL be conversation state rather than physical client presentation state: opening the conversation from another authenticated client or after a workspace restart SHALL restore the same known configuration without relying on that client's browser storage.

#### Scenario: Absent configuration is displayed without inventing a selection
- **WHEN** the agent cannot report a conversation's effective model, mode or reasoning variant
- **THEN** that absent field is displayed as unknown or not explicitly selected, not replaced with the first option or a claimed default
- **WHEN** the user sends a prompt without staging that field
- **THEN** the prompt preserves the agent's effective configuration rather than switching it

#### Scenario: A client stages an offered configuration and the agent accepts its next prompt
- **WHEN** a client stages an offered configuration, submits it or receives agent acceptance
- **THEN** A client MAY stage a different offered model, mode, or variant for its next prompt without changing another client.
- **AND** Once the agent accepts that prompt, the accepted configuration SHALL become the conversation's shared effective state and SHALL be published to subscribed clients.
- **AND** A client with no unsubmitted local selection SHALL update its controls from that publication; an explicitly staged selection remains local until submitted or discarded.

#### Scenario: Another device restores an existing conversation
- **WHEN** a user opens on a second device a conversation that previously accepted a prompt with a known model, mode, and reasoning variant
- **THEN** Chat displays that known configuration on the second device
- **AND** the second device does not derive the conversation's configuration from its own browser defaults

#### Scenario: Restart recovers provider-owned configuration
- **WHEN** the workspace restarts and a persisted conversation is opened again
- **THEN** Chat recovers every configuration field the agent persisted with that conversation
- **AND** a missing field is presented as unknown or agent-controlled rather than as a selected option

#### Scenario: Unknown configuration does not switch the conversation
- **WHEN** an existing conversation has no recoverable model or mode and the user sends a prompt without choosing one
- **THEN** the request omits that selection
- **AND** Chat does not switch the conversation to the first option listed by the current device

#### Scenario: Accepted configuration reaches another open client
- **WHEN** one client submits and the agent accepts a prompt with a different model, mode, or reasoning variant
- **THEN** that configuration becomes the conversation's effective configuration
- **AND** another subscribed client with no staged selection updates its controls without reopening the conversation

#### Scenario: An unsubmitted choice remains local
- **WHEN** one client selects a different offered model, mode, or variant but has not submitted a prompt
- **THEN** the conversation's shared effective configuration is unchanged
- **AND** another client neither displays nor applies the unsubmitted choice

#### Scenario: A staged choice survives a reload with the draft
- **WHEN** the user stages a model, mode or variant, sends nothing, and reloads the page on the same device
- **THEN** the same choice is staged again beside the draft, and the next prompt carries it
- **AND** it is dropped if the conversation's effective configuration has changed since, or its agent no longer offers the model

#### Scenario: Stale browser configuration is not authoritative
- **WHEN** browser storage contains a per-conversation selection that disagrees with the configuration recovered from the agent
- **THEN** the recovered conversation configuration wins
- **AND** the stale browser value is not sent implicitly with the next prompt

### Requirement: Compact touch composition preserves safe targets and conversation space

Compact touch Chat SHALL retain inline primary actions, one configuration/context pill, safe targets and bounded independent work cards without manual Continue UI. Viewport layout, safe areas, menus, reading anchors and request answering SHALL preserve reachable controls/drafts. Visible controls SHALL activate on the first tap during composition, with or without live updates. No manual Continue supersedes earlier availability/suppression rules without changing delivery/background API semantics.

#### Scenario: Touch Chat presents composer actions and configuration, with or without Hub automatic-steer policy
- **WHEN** touch Chat presents composer actions and configuration, with or without Hub automatic-steer policy
- **THEN** Touch chat SHALL keep inline Attach, one two-line pill of model, mode and effort, then actual context, Send with described Space-hold Queue access, and separate Stop while there is something to stop.
- **AND** The pill SHALL NOT repeat the agent, which the header names, and SHALL say "Auto" where the agent chooses the model.
- **AND** Where the pill is too narrow, the effort SHALL drop out first and then the mode, before the model name is shortened; a very long model name MAY be shortened sooner.
- **AND** Where Stop beside the pill would leave no room for the model name, Stop and Send SHALL take a row of their own, with Send where it was.
- **AND** The pill SHALL directly open the existing single adaptive configuration picker and SHALL show actual occupancy plus used/limit where known, explicitly distinguishing estimated values from cumulative usage.
- **AND** Where no occupancy is reported, the pill SHALL say nothing about context.
- **AND** The top Options trigger/panel and duplicate touch context circle SHALL be absent.
- **AND** Unique account usage SHALL remain reachable.
- **AND** Manual Continue and What continues UI SHALL be absent in all chat modes, including standalone, with no replacement menu; the existing background API and authenticated automatic-steer policy SHALL remain unchanged.
- **AND** Standalone SHALL NOT gain automatic Hub policy.
- **AND** Visible composer action targets SHALL be at least 44×44 CSS pixels, with at least 8px separation between adjacent mutation actions, visible focus and non-overlapping hit regions.
- **AND** Unsupported actions SHALL be absent.
- **AND** Fixed keyboard delivery SHALL follow the approved Steer default; touch Enter newline semantics SHALL remain unchanged.

#### Scenario: Touch work cards retain layout budgets across disclosure and viewport states
- **WHEN** touch worker or pending cards are displayed, whether or not disclosure, viewport geometry, focus or text size changes
- **THEN** the in-flow dock SHALL retain its normal aggregate visual-height caps when both cards are collapsed: 35%, 25% from 48rem width, and 24% during hardware-keyboard editing.
- **AND** Loaded collapsed phone layouts SHALL leave at least 40% of the visual band for the transcript, and tested collapsed tablet layouts at least 35%, wherever measured minimum headers, whole action rows and composer physically permit it.
- **AND** When either card is expanded, the measured expanded-card policy below SHALL replace those caps and reading shares.
- **AND** In insufficient short bands the transcript SHALL yield space while both card headers and composer remain visible; touch SHALL NOT introduce a Show work fallback or hide either header.
- **AND** The worker disclosure SHALL remain below the transcript and above the composer through focus, repaint, keyboard show/hide, viewport resize and pan, rather than implicitly becoming a top sheet or reordering those regions.
- **AND** The sibling cards SHALL have independently scrolling content panes and no shared outer scroller, remaining content-sized for short lists.
- **AND** Opening and closing details SHALL preserve composing drafts and owned focus without forced keyboard blur.
- **AND** Composer Attach/picker/Send/Stop and existing pending replacement/batch safety SHALL remain reachable.
- **AND** Safe-area handling, measured desktop geometry, explicit bottom pinning, remote reading anchors and interaction-request answering SHALL be preserved.
- **AND** Larger text SHALL retain readable warnings and reachable primary controls using scrolling/reduced secondary content rather than shrunken targets.

#### Scenario: A low, wide screen shows Chat
- **WHEN** Chat is at least 600px wide and at most 640px high without a keyboard, as on a folded iPhone Duo or a phone on its side
- **THEN** the message field and the composer's controls share one row until the field has focus, the controls taking the larger part
- **AND** the workspace and agent names stand in the conversation chooser's row
- **AND** pressing a composer control does not move it before it is released
- **AND** a screen that becomes low by a fold or a turn shows that row at once, also while another composer control has focus

#### Scenario: A request waits on a screen lower than its card
- **WHEN** the active request's card is taller than the transcript's visible part
- **THEN** its answer row stays in view on the transcript's lower edge, also after an option is chosen
- **AND** the chosen option is not behind the row

#### Scenario: Menus fit and dismiss without activating underlying controls
- **WHEN** a reader opens, navigates or dismisses a menu
- **THEN** the menu fits the visual viewport and supports keyboard navigation and one-layer Escape with invoker restoration
- **AND** outside touch dismissal is consumed without activating the underlying action

#### Scenario: Visible controls activate on the first tap throughout composition
- **WHEN** a reader first taps any visible control during composition, whether incoming live updates are arriving or not
- **THEN** the control activates on that first tap without discarding the draft or attachment/configuration state

#### Scenario: Live and reduced-motion presentation preserve focus and truthful announcements
- **WHEN** Chat presents live updates or reduced-motion presentation
- **THEN** it does not steal focus or fabricate completion announcements

#### Scenario: Keyboard and landscape keep conversation space
- **WHEN** loaded touch chat uses 390px width with a 380px or 450px visual band, or 844px landscape width with a 230px visual band and the existing safe-area fixtures
- **THEN** Attach, the real picker, Send and Stop fit inside the visual band with their minimum targets/gaps
- **AND** collapsed cards leave at least 40% wherever measured minimum chrome permits it; expanded cards use the measured small-strip policy, and insufficient short bands retain both headers and reachable pending replacement/batch safety instead

#### Scenario: Two closed cards in the insufficient landscape keyboard band
- **WHEN** a 230px visual band has a 44px app header, a composer whose input holds its two-line minimum, and two closed cards plus spacing requiring 72px
- **THEN** the conversation keeps the space that remains after the header, the composer and both card headers, rather than the infeasible 92px normal floor
- **AND** the composer input is not reduced below two lines to give the conversation more room; only the one-line fallback, where two lines cannot fit with the controls, applies
- **AND** both card headers and composer actions remain fully visible without a touch Show work fallback

#### Scenario: Hardware keyboard and tablet budgets stay bounded
- **WHEN** loaded 390×844 chat is focused without a software keyboard, or the tested 768×1024 and 1024×768 tablet layouts are used
- **THEN** collapsed cards respect their applicable height cap and expanded cards use the measured small-strip policy, retaining the bottom safe inset
- **AND** the transcript keeps the applicable collapsed share or expanded strip without outer-surface scrolling

#### Scenario: Options dismiss without executing an underlying action
- **WHEN** a touch user taps outside the configuration picker over Revert, Send or Stop
- **THEN** only the picker dismisses and no underlying mutation is sent
- **AND** Escape closes only the top layer and restores its invoker or surviving equivalent

#### Scenario: Disclosure changes preserve the reading intention
- **WHEN** pending/worker details expand, collapse or settle while the reader is remotely scrolled or explicitly bottom-pinned
- **THEN** the current reading anchor or explicit bottom-pin intention is preserved respectively
- **AND** controls remain hit-testable after final layout reservation and reduced-motion handling

### Requirement: Users can prompt, queue, and cancel the active conversation

Users SHALL be able to submit content, queue follow-ups, edit or remove pending messages, and cancel active work without losing history or drafts. Pending input SHALL remain ordered beside the composer with frozen queued configuration; cancellation SHALL pause it, and fixed Send/Stop semantics SHALL prevent accidental delivery.

#### Scenario: A user submits text or attachments while a conversation is running or its pending bound is reached
- **WHEN** a user submits text or attachments to an idle or running conversation, including at its pending-message bound
- **THEN** The Chat composer SHALL submit a message with content — non-empty text, at least one image attachment, or both — to the selected conversation and clearly distinguish ready, sending, running, interrupted, and failed states.
- **AND** A prompt submitted while the conversation is running SHALL be held in a workspace-owned queue rather than delivered to the agent mid-turn.
- **AND** The exception is a prompt the user explicitly submits as a steer to an agent that declares `steering`, which "OpenCode 2.x conversations can steer the running turn" governs.
- **AND** Pending messages, steers and queued messages alike, SHALL be presented adjacent to the composer as one list in delivery order, with steers listed before queued messages.
- **AND** Each SHALL be visibly labelled with its delivery and SHALL NOT appear as part of the running turn's timeline.
- **AND** While the agent continues to stream output, pending messages SHALL remain adjacent to the composer rather than drifting into the transcript.
- **AND** Pending messages SHALL be bounded per conversation, with steers and queued messages counted together.
- **AND** A submission that would exceed the bound SHALL be refused without altering the pending messages, with the draft preserved.

#### Scenario: A held prompt, skill, slash command, or /reload is delivered, edited, or removed
- **WHEN** a held prompt, skill, slash command, or /reload is delivered, edited, or removed
- **THEN** Every message held in the workspace's queue SHALL stay held until delivery, whatever its kind: prompts, skills, slash commands, and `/reload`.
- **AND** When the running turn ends on its own, the workspace SHALL deliver held messages to the agent one at a time in submission order.
- **AND** Each held message SHALL be delivered under the model, mode, and reasoning variant fixed at its submission.
- **AND** A delivered message SHALL leave the dock and begin its own turn at the end of the timeline.
- **AND** The user SHALL be able to remove any message that is still pending; a removed message is never delivered.
- **AND** Removal of a message that has already been delivered SHALL be refused without altering the conversation.
- **AND** The user SHALL be able to edit a pending message where it stands: it keeps its place among the queued messages, and the invoking client's composer receives its text and attachments with Save and Cancel edit.
- **AND** A message under edit SHALL NOT be delivered, sent now or steered, and no message behind it SHALL be delivered automatically before it. Steer and Send now on a message behind it still work.
- **AND** A draft already in the composer SHALL NOT be mixed with the edited message; it is set aside as below.

#### Scenario: The reader cancels work, later resumes a dormant queue, or encounters transport uncertainty
- **WHEN** the reader cancels work, later resumes a dormant queue, or encounters transport uncertainty
- **THEN** The user SHALL be able to cancel an active turn without deleting its completed history.
- **AND** Cancellation SHALL NOT deliver pending messages.
- **AND** They remain pending, removable, and visible, and are presented as paused.
- **AND** The pending list's header, open or closed, SHALL say once for the whole queue "Paused" and that the user's next message sends them first, in this order; for a steering agent, that they resume when the user sends a message.
- **AND** The queue stays dormant until the user next submits a prompt, which joins the end of the queue and resumes delivery from its head.
- **AND** The other ways out of the dormant state are switching an entry to steer and Send now.
- **AND** Transport failure SHALL preserve the draft until acceptance is known; uncertain Hub steer actions follow the unconfirmed, no-automatic-replay contract below.

#### Scenario: The reader uses Send, explicit Queue, Stop, or keyboard submission during cancellation
- **WHEN** the reader uses Send, explicit Queue, Stop, or keyboard submission during cancellation
- **THEN** Send SHALL remain visible while work runs and SHALL steer ordinary text on a steering agent, or queue when steering is unsupported.
- **AND** Explicit Queue submission SHALL remain available through the existing hold and Alt/Option+Enter paths; commands and attachments SHALL retain mandatory queue semantics.
- **AND** Send and explicit Queue remain usable without configuring a per-device default or using a delivery selector
- **AND** A separate Stop button SHALL cancel active work without submitting or discarding an unsent draft.
- **AND** Send SHALL be unavailable for an empty draft, during submission, or while a cancellation request is pending.
- **AND** The shared submit path SHALL also refuse keyboard submission during cancellation, preserving the draft and discarding any one-shot delivery override from the refused attempt.

#### Scenario: Visible Send works while busy for every agent
- **WHEN** the user clicks or taps Send with a non-empty draft while work runs
- **THEN** the draft is submitted with the selected delivery, or queued when the agent does not support steering
- **AND** the running turn is not cancelled

#### Scenario: Stop does not send the draft
- **WHEN** the user activates Stop while work runs and an unsent draft exists
- **THEN** only cancellation is requested and the draft remains intact

#### Scenario: Keyboard submission cannot bypass pending cancellation
- **WHEN** a cancellation request is pending and the user presses Enter or Option/Alt+Enter
- **THEN** no prompt is sent and the draft remains intact
- **AND** after cancellation settles, a normal submission uses fixed Steer rather than any Queue override from the refused attempt

#### Scenario: Empty prompt is not submitted
- **WHEN** the composer contains only whitespace and no pending attachments
- **THEN** the send action is unavailable and no mutation is sent

#### Scenario: An image-only message is submittable
- **WHEN** the composer contains only whitespace but at least one pending attachment
- **THEN** the send action is available and the message submits with empty text

#### Scenario: Follow-up queues while the agent works
- **WHEN** the user submits a prompt with queue delivery while the selected conversation is running
- **THEN** the message is held by the workspace rather than delivered to the agent
- **AND** it is presented adjacent to the composer, labelled as queued

#### Scenario: Follow-up on an agent without steering always queues
- **WHEN** the conversation's agent does not declare `steering` and the user submits a prompt while it is running
- **THEN** the message is held and labelled as queued
- **AND** no steer choice is offered

#### Scenario: Commands always queue
- **WHEN** the user submits a skill, a slash command, or `/reload` while the conversation is running, whatever the selected delivery
- **THEN** it is held in the workspace's queue in submission order
- **AND** it is not delivered to the agent mid-turn

#### Scenario: Queued messages stay with the composer while output streams
- **WHEN** the agent continues streaming output after messages were queued
- **THEN** the pending messages remain adjacent to the composer
- **AND** no pending message appears between items of the running turn

#### Scenario: A queued message is delivered when the turn ends
- **WHEN** the running turn completes on its own while messages are held
- **THEN** the workspace delivers the oldest held message to the agent under its submission-time model, mode, and variant
- **AND** it leaves the dock and starts its own turn at the end of the timeline

#### Scenario: A queued message can be removed
- **WHEN** the user removes a message that is still held
- **THEN** it disappears from the dock on every client
- **AND** it is never delivered to the agent

#### Scenario: A full queue refuses further submissions
- **WHEN** a conversation's pending steers and queued messages together are at the bound and the user submits another prompt while the agent works
- **THEN** the submission is refused and the draft is preserved
- **AND** the pending messages are unaffected

#### Scenario: A queued message can be edited
- **WHEN** the user edits a message that is still held
- **THEN** it stays at its place in the dock on every client, marked "Being edited", and says when later messages wait for it
- **AND** the invoking client's composer receives its text and attachments, Send reads "Save", and "Cancel edit" stands above the field

#### Scenario: An edit is saved or cancelled
- **WHEN** the user saves the edit
- **THEN** the new text and attachments stand at the same place among the queued messages under the configuration of the original submission, whose model decides whether it can carry images, and delivery goes on from there
- **AND** an empty message cannot be saved, and a slash command keeps to the rules for commands
- **WHEN** the user cancels the edit
- **THEN** the message is as it was before

#### Scenario: The reply ends while a message is edited
- **WHEN** the running turn ends while a pending message is under edit
- **THEN** the messages before it are delivered in order, and it and the messages behind it wait
- **AND** once the edit is saved or cancelled, or the message is removed, delivery goes on unless a cancellation paused the queue

#### Scenario: An edit outlives the page
- **WHEN** the page reloads or its connection is lost while a message is under edit
- **THEN** the message stays held and the same browser goes on with the edit and the text typed so far

#### Scenario: A message is edited from two screens
- **WHEN** another client shows a message that is under edit
- **THEN** it says so there, and Edit takes the edit over with the message's stored text
- **AND** the first client is told that its edit ended and keeps its text as a draft, and a late Save from it is refused without changing the message

#### Scenario: A message is edited while a draft is being written
- **WHEN** the composer holds text or images and the user edits a pending message
- **THEN** the composer holds the pending message alone, and a notice says that the other draft is kept
- **AND** the kept draft returns to the composer once the edit is saved or cancelled, and its text survives a reload
- **AND** a refused Save leaves both as they were
- **AND** text and images added while a Save is on its way stay in the composer as a draft

#### Scenario: A third text would need a place
- **WHEN** a draft is kept, the composer is not empty, and the user edits another pending message
- **THEN** the message stays pending and Chat says that the current text has to be sent or cleared first
- **WHEN** a message is under edit and the user edits another
- **THEN** the other stays as it is and Chat says that the open edit has to be saved or cancelled first

#### Scenario: Removing an already-delivered message is refused
- **WHEN** a removal arrives for a message the workspace has already delivered to the agent
- **THEN** the removal is refused without altering the conversation
- **AND** the client learns the message is no longer held

#### Scenario: Cancellation preserves completed content
- **WHEN** the user cancels a running turn
- **THEN** OpenCode is asked to abort that turn without resuming
- **AND** content and tool activity already received remain in the timeline with an interrupted outcome

#### Scenario: Cancellation leaves the queue dormant
- **WHEN** the user cancels a running turn while messages are pending
- **THEN** the pending messages remain visible and removable, presented as paused
- **AND** none of them is delivered as a consequence of the cancellation
- **AND** the list's header says once that the user's next message resumes delivery, and for an agent without steering that they go before that message

#### Scenario: A new submission resumes a dormant queue
- **WHEN** the user submits a prompt while the conversation is idle and messages are held from before a cancellation
- **THEN** the new message joins the end of the queue
- **AND** delivery resumes from the head of the queue in submission order

#### Scenario: Submitting while idle sends at once
- **WHEN** the conversation is idle and nothing is held
- **THEN** a submitted prompt starts its turn immediately whatever the selected delivery

#### Scenario: The surface names its agent
- **WHEN** a conversation is open and the agent has reported its identity
- **THEN** the surface names that agent
- **AND** no user-visible text names a different agent
- **AND** the name SHALL come from what the agent reports, and text presented to the user SHALL NOT assume a particular agent, so installing a different agent changes the name shown and nothing else

#### Scenario: Ways of working are presented as modes
- **WHEN** the agent offers more than one way of working, such as building and planning
- **THEN** the user selects between them as modes
- **AND** they are not labelled agents
- **AND** "agent" SHALL name only the program Chat talks to

#### Scenario: An undeclared proactive control leaves nothing behind
- **WHEN** the agent does not declare the capability behind a control the surface offers the user to start an operation, such as a mode or model picker
- **THEN** that control is absent from the surface
- **AND** the controls for declared capabilities are unaffected
- **AND** the control SHALL NOT be shown inert, empty or with an error in place of being absent
- **AND** reactive interaction controls, which appear only in response to an agent-raised request, are governed by "Users can resolve agent interaction requests in context" instead

### Requirement: OpenCode 2.x conversations can steer the running turn

OpenCode 2.x SHALL declare steering and support fixed steer/queue actions, safe withdrawal and uncertainty handling, paused-batch resume, and agent-owned pending reconciliation. The dock SHALL retain ordered user entries and accessible, bounded, responsive pending controls without changing unsupported-agent semantics.

#### Scenario: An agent declares whether it can deliver, withdraw, or switch input at a running turn's safe step boundary
- **WHEN** an agent declares whether it can deliver, withdraw, or switch input at a running turn's safe step boundary
- **THEN** An agent that can deliver a message into its running turn at the next safe step boundary, and can withdraw or switch a message before then, SHALL declare the `steering` capability.
- **AND** The OpenCode 2.x agent SHALL declare it.
- **AND** The OpenCode 1.x agent and the Claude Code agent SHALL NOT declare it.

#### Scenario: A steering conversation is running or has pending input and the user chooses Send, keyboard delivery, or hold-to-queue
- **WHEN** a steering conversation is running or has pending input and the user chooses Send, keyboard delivery, or hold-to-queue
- **THEN** While a conversation whose agent declares `steering` is running or has pending messages, the composer SHALL offer two deliveries through fixed actions.
- **AND** Tap Send and desktop Enter SHALL steer.
- **AND** Touch Enter SHALL insert a newline, idle or busy, including while a command candidate is shown; Ctrl/Command+Enter SHALL explicitly steer. ⌥Enter (Option/Alt+Enter) SHALL queue where the choice is offered.
- **AND** Steer SHALL be the fixed keyboard default, not a per-device setting; legacy saved delivery choices SHALL be ignored without deleting browser settings.
- **AND** There SHALL be no delivery-default Settings path, Send dropdown, replacement selector or added layout height.
- **AND** The existing Send hold SHALL arm for 500ms, count down for two seconds and queue once at 2500ms; release during the armed countdown SHALL cancel.
- **AND** Commands and attachment-bearing drafts SHALL retain mandatory queue semantics, and idle submission SHALL retain immediate delivery.
- **AND** Explicit HTTP delivery and dock delivery actions, capability gates and unsupported agents' queued follow-ups SHALL remain unchanged.

#### Scenario: A steer is admitted, remains pending with the agent, or is delivered into the timeline
- **WHEN** a steer is admitted, remains pending with the agent, or is delivered into the timeline
- **THEN** A steer SHALL be handed to the agent at once and kept pending by the agent until the agent delivers it.
- **AND** Steers SHALL be delivered before any held message.
- **AND** The expanded dock SHALL list the user's pending steers, from any client of the conversation, labelled "Steer", and SHALL NOT list the agent's own internal inbox entries.
- **AND** A steer SHALL NOT appear in the timeline until the agent reports it delivered, at which point it SHALL appear as an ordinary user message.
- **AND** Outside compact keyboard/short-landscape mode, pending steers SHALL carry the dock note that they run with the conversation's model and mode as they stand when they are delivered.

#### Scenario: The user switches, edits, or removes a pending steer or queued entry
- **WHEN** the user switches, edits, or removes a pending steer or queued entry
- **THEN** For each pending entry, the user SHALL be able to:
  - switch a queued message to steer, which hands it to the agent as a steer at once; on a dormant queue or an idle conversation this is how a held message is sent now;
  - switch a steer back to queue, which withdraws it from the agent and holds it in the workspace's queue in its submission order;
  - edit a steer, which withdraws it from the agent and holds it below the remaining steers while it is edited; it goes back in behind them;
  - remove a steer, which withdraws it from the agent.

#### Scenario: Withdrawal races native delivery and the agent confirms or refuses cancellation
- **WHEN** a steer withdrawal is requested and the agent confirms or refuses it, including a race with native delivery
- **THEN** Withdrawing a steer SHALL complete only when the agent confirms the withdrawal.
- **AND** If the agent delivers the steer first, the withdrawal SHALL fail, the message SHALL stay delivered, and the user SHALL be told it was already delivered.
- **AND** A message SHALL never be delivered twice.

#### Scenario: Native withdrawal is unconfirmed or the client retries withdrawal-specific uncertainty
- **WHEN** native withdrawal is unconfirmed or the client retries withdrawal-specific uncertainty
- **THEN** An unconfirmed withdrawal SHALL keep the pending entry and private draft visible.
- **AND** Absence from a passive inbox/history snapshot SHALL NOT by itself confirm cancellation.
- **AND** A client with withdrawal-specific uncertainty SHALL offer **Retry withdrawal**, which explicitly repeats only native cancellation of the same inbox ID.
- **AND** It SHALL NOT edit, convert, resubmit the original input, automatically retry any mutation, or allow concurrent actions on that entry.
- **AND** Admission/resume uncertainty SHALL NOT grant withdrawal retry.
- **AND** Resume uncertainty SHALL remain read-only; settled unknown admission MAY offer only the token-fenced local discard defined below.

#### Scenario: A skill, slash command, or /reload is pending in the queue
- **WHEN** a skill, slash command, or /reload is pending in the queue
- **THEN** Skills, slash commands, and `/reload` in the queue SHALL NOT offer the switch to steer.

#### Scenario: Turn cancellation pauses pending steers and the reader resumes the paused batch or submits a new steer
- **WHEN** turn cancellation pauses pending steers and the reader resumes the paused batch or submits a new steer
- **THEN** Cancelling the turn SHALL leave pending steers with the agent and SHALL present them as paused.
- **AND** A steer is paused when it was pending before the conversation last became idle.
- **AND** The dock SHALL offer one action labelled `Send N paused steers now`, which resumes the agent so that it delivers every pending steer.
- **AND** Submitting a new steer SHALL also resume delivery of paused steers.

#### Scenario: Worker and pending cards share constrained desktop or touch dock space
- **WHEN** worker and pending cards share constrained desktop or touch dock space
- **THEN** The pending card SHALL have an always-visible count header outside its own contained content scrollport.
- **AND** Worker and pending cards SHALL share only a height budget, never an aggregate scroller, as specified by Desktop work shares measured panel space.
- **AND** With both cards collapsed, desktop normally uses 40% of measured panel height capped at 25rem; touch normally uses 35% of visual height, 25% at tablet widths from 48rem, or 24% during hardware editing.
- **AND** With either expanded, the measured expanded-card policy in Desktop work shares measured panel space SHALL supersede these caps and the earlier 40% phone/35% tablet transcript reserves.
- **AND** The pending list SHALL show a bottom fade only while content remains below.
- **AND** Entries SHALL retain distinct Steer/Queue badges, Paused chips and existing timing labels.
- **AND** Pending actions SHALL be at least 36 points high and 12px apart in touch mode and SHALL retain the compact 32px desktop targets with 8px gaps, visible focus outlines and contextual accessible names.
- **AND** Successful mutations SHALL not add confirmation notices; refusals and unknown receipts SHALL retain operation-scoped feedback without duplicate red errors.

#### Scenario: Pending messages coexist with software-keyboard mode, short touch landscape, or growing dock content
- **WHEN** pending messages coexist with software-keyboard mode, short touch landscape, or growing dock content
- **THEN** software-keyboard mode or short touch landscape SHALL collapse the work dock to a pending-count summary rather than hide it when pending messages exist
- **AND** Any paused-steer batch Send action SHALL retain a 44px target, and the count-only replacement warning SHALL remain readable while typing or editing a pending entry.
- **AND** Entry details and the routine model-at-delivery note MAY be hidden in this compact state; the replacement warning SHALL NOT be hidden.
- **AND** Dock growth SHALL reserve its final bounded layout height before a visual reveal, respect reduced motion, and preserve a remote-update reading anchor and deliberate bottom pinning.
- **AND** Sending a prompt that is held as a pending message SHALL preserve the current reading position and follow intent: paused readers remain paused, while readers already following continue to follow latest content.

#### Scenario: The workspace attaches to a conversation or reconnects to the owning agent
- **WHEN** the workspace attaches to a conversation or reconnects to the owning agent
- **THEN** the workspace SHALL reconcile the pending steers with the agent's own list, so the dock shows steers raised while the stream was interrupted or by another client

#### Scenario: Hidden delivery does not erase an uncertain withdrawal
- **WHEN** a withdrawal is unconfirmed and a later inbox read is empty while V2 history hides reverted messages
- **THEN** the original pending entry and attachments remain inspectable, and no removal is published based on that absence

#### Scenario: An explicit withdrawal retry does not resend input
- **WHEN** the user activates Retry withdrawal
- **THEN** only cancellation of the original inbox ID is requested again, with no prompt or new message ID
- **AND** confirmed cancellation removes the entry, confirmed delivery removes it with an already-delivered warning, and an inconclusive result keeps it visible

#### Scenario: Short desktop budgets use the panel rather than the window
- **WHEN** six long pending messages occupy a 1280px-wide desktop window at 600px or 480px height, or the panel is shorter than its window
- **THEN** the queue is bounded by the measured panel height and Send and Stop remain inside that panel and hit-testable

#### Scenario: Keyboard retains pending safety information
- **WHEN** a replacement is staged with paused steers, or a pending message is edited into the focused touch composer
- **THEN** compact pending counts remain visible while typing
- **AND** any paused-steer batch Send action and replacement warning remain available above the composer

#### Scenario: Dock growth preserves reading intent with either motion preference
- **WHEN** remote work grows the dock while the user reads an earlier message, then the user deliberately returns to latest and submits a prompt
- **THEN** the earlier reading anchor survives the remote update and the submitted exchange remains bottom-pinned through dock growth
- **AND** reduced motion omits the reveal animation without changing these positioning rules

#### Scenario: Steering is offered only where declared
- **WHEN** a running conversation's agent declares `steering`
- **THEN** the composer offers steer and queue delivery
- **AND** on a conversation whose agent does not declare it, no steer choice appears and busy submissions queue

#### Scenario: Desktop Enter always steers ordinary text
- **WHEN** the desktop user presses Enter with an ordinary-text draft while a steering agent works, including with a legacy saved Queue default
- **THEN** the message is handed to the agent as a steer
- **AND** the dock lists it labelled "Steer", ahead of any queued messages

#### Scenario: Option+Enter explicitly queues
- **WHEN** the user presses ⌥Enter while the steering delivery choice is offered, including with a legacy saved Queue default
- **THEN** the message is held in the workspace's queue labelled "Queue"

#### Scenario: Legacy delivery defaults are ignored after reload
- **WHEN** a browser with a saved Queue default opens or reloads a steering conversation
- **THEN** desktop Enter or touch Ctrl/Command+Enter steers ordinary text and Alt/Option+Enter queues where offered
- **AND** hints describe these fixed shortcuts without changing saved browser settings or adding a configuration control

#### Scenario: Touch Enter is always a newline
- **WHEN** a touch user presses unmodified Enter while idle, busy, or viewing a command candidate
- **THEN** a newline is inserted without a prompt mutation
- **AND** Send or Ctrl/Command+Enter remains the explicit submission path

#### Scenario: The delivery menu is available on touch
- **WHEN** the user opens the separate delivery selector while the agent works
- **THEN** both Steer and Queue are offered by name
- **AND** the action rail keeps its layout

#### Scenario: Selecting delivery is not submission
- **WHEN** the user chooses Queue or Steer with an existing draft
- **THEN** the selector shows the choice, the draft remains, and focus returns to the composer
- **AND** no prompt or cancellation request is made until the corresponding explicit action is activated

#### Scenario: A steer joins the turn at the next step
- **WHEN** a steer is pending and the agent reaches its next step boundary
- **THEN** the agent delivers the steer into the running turn
- **AND** it leaves the dock and appears in the timeline as a user message

#### Scenario: A steer shown pending is not yet in the timeline
- **WHEN** a steer has been handed to the agent but not delivered
- **THEN** it appears only in the dock
- **AND** the timeline contains no user message for it

#### Scenario: Duplicate or image-only entries remain distinguishable
- **WHEN** pending entries have duplicate text or only attachments
- **THEN** their action names include distinct human-readable pending-message numbers
- **AND** a pending entry retains its number across reordering, delivery switches and sibling removal during the current client view

#### Scenario: Repeated successful mutations each announce once
- **WHEN** the user successfully removes, moves or sends two pending messages in succession
- **THEN** each success produces one polite live update even if the words are identical
- **AND** later routine paints do not replay the retained note

#### Scenario: Pending steers note the model they run with
- **WHEN** at least one steer is pending outside compact keyboard/short-landscape mode
- **THEN** the dock says that steers run with the conversation's model and mode at delivery

#### Scenario: A queued message is switched to steer
- **WHEN** the user switches a held message to steer while the agent works
- **THEN** the message leaves the workspace's queue and is handed to the agent as a steer with its attachments
- **AND** every client shows it labelled "Steer"

#### Scenario: A steer is switched back to queue
- **WHEN** the user switches a pending steer to queue and the agent confirms the withdrawal
- **THEN** the message is held in the workspace's queue in its submission order, labelled "Queue"
- **AND** the agent does not deliver it mid-turn

#### Scenario: A steer delivered before it could be withdrawn
- **WHEN** the user switches, edits, or removes a pending steer and the agent delivers it before confirming the withdrawal
- **THEN** the user is told the message was already delivered
- **AND** it appears once in the timeline and is not held, returned to the composer, or delivered again

#### Scenario: A steer is edited
- **WHEN** the user edits a pending steer and the agent confirms the withdrawal
- **THEN** it stays in the dock on every client, held by the workspace and marked "Being edited", and the invoking client's composer receives its text and attachments
- **WHEN** the edit is saved or cancelled while the turn runs
- **THEN** the message is handed to the agent as a steer again
- **WHEN** the edit ends after the turn did or while the queue is paused
- **THEN** the message stays queued at its place

#### Scenario: Commands cannot be steered
- **WHEN** a skill, slash command, or `/reload` is held in the queue
- **THEN** its entry offers no switch to steer
- **AND** submitting one with the steer delivery holds it in the queue

#### Scenario: Cancel pauses pending steers
- **WHEN** the user cancels the running turn while steers are pending
- **THEN** the agent is not resumed and no steer is delivered
- **AND** the steers remain in the dock presented as paused

#### Scenario: Send now wakes paused steers together
- **WHEN** steers are paused and the user chooses the dock's Send N paused steers now action
- **THEN** the agent resumes and delivers every paused steer
- **AND** the control said beforehand that all paused steers go together

#### Scenario: A new steer resumes paused steers
- **WHEN** steers are paused and the user submits a new steer
- **THEN** the paused steers and the new one are delivered

#### Scenario: Pending steers survive a reload
- **WHEN** a client reloads while steers are pending
- **THEN** the dock lists the same pending steers, with the same paused states

#### Scenario: Steers raised while disconnected are recovered
- **WHEN** a steer was handed to the agent while the workspace's stream was interrupted
- **THEN** after reconnecting, the dock lists it as pending

#### Scenario: Internal inbox entries are not shown
- **WHEN** the agent holds a pending entry that is not a user message, such as a synthetic note, a compaction, or a move
- **THEN** the dock does not list it

### Requirement: A paused or idle queued message can be sent now

Where send-now is declared, held messages SHALL be deliverable ahead of the queue under agent-specific steering rules. Sending with paused steers SHALL name and confirm the batch effect while preserving the remaining held queue.

#### Scenario: An OpenCode 2.x, Claude Code, or OpenCode 1.x agent reports send-now support
- **WHEN** an OpenCode 2.x, Claude Code, or OpenCode 1.x agent reports send-now support
- **THEN** An agent that can deliver a held message ahead of the rest of the queue SHALL declare the `send-now` capability.
- **AND** The OpenCode 2.x and Claude Code agents SHALL declare it.
- **AND** The OpenCode 1.x agent SHALL NOT declare it.
- **AND** A held message SHALL offer Send now only when its agent declares `send-now`.

#### Scenario: Send now targets held input on a steering agent while running, dormant, or idle
- **WHEN** Send now targets held input on a steering agent while running, dormant, or idle
- **THEN** On an agent that declares `steering`, Send now SHALL hand the held message to the agent as a steer.
- **AND** This is the same operation as switching it to steer, and it is available while the turn runs, while the queue is dormant, and while the conversation is idle.

#### Scenario: Send now names what it sends
- **WHEN** a held message offers Send now while other messages are held too
- **THEN** its action reads "Send only this", because the others stay held
- **WHEN** it is the only held message
- **THEN** its action reads "Send now"

#### Scenario: A queued Send now would also deliver paused steers and the reader confirms or cancels
- **WHEN** a queued Send now would also deliver paused steers and the reader confirms or cancels
- **THEN** the queued Send now control SHALL explicitly name that it also sends paused steers and SHALL confirm that batch effect before submission
- **AND** Cancelling the confirmation SHALL leave all pending messages unchanged.
- **AND** The remaining held queue SHALL stay dormant.

#### Scenario: Send now targets an agent that supports send-now without steering
- **WHEN** Send now targets an agent that supports send-now without steering
- **THEN** On an agent that declares `send-now` but not `steering`, Send now SHALL be offered only while the held queue is dormant or the conversation is idle, never while a turn runs.
- **AND** Send now SHALL deliver that message immediately, ahead of the other held messages, under the configuration fixed at its submission.
- **AND** The other held messages SHALL remain held in submission order.

#### Scenario: Claude Code sends a dormant queued message now
- **WHEN** a Claude Code conversation's queue is dormant after a cancellation and the user chooses Send now on a held message
- **THEN** that message is delivered and starts its turn
- **AND** the other held messages remain held in submission order

#### Scenario: Send now is unavailable while a Claude Code turn runs
- **WHEN** a Claude Code conversation is running
- **THEN** held messages offer no Send now

#### Scenario: OpenCode 2.x Send now steers
- **WHEN** an OpenCode 2.x conversation has held messages and the user chooses Send now on one
- **THEN** the message is handed to the agent as a steer

#### Scenario: OpenCode 1.x offers no Send now
- **WHEN** the conversation's agent is OpenCode 1.x, which does not declare `send-now`
- **THEN** held messages offer no Send now
- **AND** a direct send-now request is refused without changing the queue

### Requirement: Chat configuration uses one adaptive searchable picker

Chat SHALL expose supported configuration through one adaptive searchable picker and summary trigger. Search SHALL use the available model inventory; staged values SHALL travel with the next prompt, and unknown or unavailable effective values MUST NOT become false selections.

#### Scenario: The composer displays the active agent's supported configuration values
- **WHEN** the composer displays the active agent's supported configuration values
- **THEN** Chat SHALL expose model, mode, and reasoning configuration through one configuration trigger rather than separate composer controls.
- **AND** The trigger SHALL summarize the displayed model when model selection is supported and SHALL have an accessible name that identifies every displayed configuration value.
- **AND** A capability the active agent does not declare MUST be absent from both the trigger summary and picker.

#### Scenario: The reader opens the configuration picker on desktop or touch
- **WHEN** the reader opens the configuration picker on desktop or touch
- **THEN** The picker SHALL use one interaction layer.
- **AND** On desktop it SHALL remain within the Chat panel's width and appear in relation to the trigger.
- **AND** It SHALL remain within the Chat panel's height too, unless that leaves too little room for its controls and a usable part of the model list; then it SHALL use the window's height.
- **AND** In touch mode it SHALL appear as a bottom sheet with the workspace switcher's form: a handle, its title, a cross and a dark backdrop.
- **AND** The sheet SHALL stand on the lower edge of the current visual viewport and cover the tab bar there.
- **AND** It MUST NOT open a second nested sheet for model selection.

#### Scenario: The reader searches the available model inventory or receives no matching results
- **WHEN** the reader searches the available model inventory or receives no matching results
- **THEN** Model search SHALL operate on the already available model inventory and match case-insensitively across model name, provider name, provider identifier, and model identifier.
- **AND** Results SHALL identify the human-readable model first, show provider and provider/model identifiers as secondary information, group available models by provider, expose a result count, and distinguish the displayed selection without relying on colour alone.
- **AND** Empty groups SHALL disappear when filtering, and an empty result SHALL be stated explicitly.

#### Scenario: The reader changes configuration or the effective model is unknown or unavailable
- **WHEN** the reader changes configuration or the effective model is unknown or unavailable
- **THEN** Choosing model, mode, or reasoning SHALL update the displayed staged configuration immediately and SHALL preserve the existing rule that staged values travel with the next prompt.
- **AND** An unavailable effective value SHALL remain identifiable but MUST NOT be offered as a newly selectable value.
- **AND** Where no explicit model override exists, the picker SHALL describe the agent-controlled choice without claiming a model Uatu does not know, and the trigger SHALL say "Auto", as "Model: Auto" where it has room.

#### Scenario: Desktop opens one anchored configuration panel
- **WHEN** a desktop user activates the configuration trigger
- **THEN** one configuration panel opens within the Chat panel's usable bounds
- **AND** where an enlarged terminal leaves Chat short, it reaches past Chat's top or bottom within the window, and the list still shows several models
- **AND** model search, mode, and applicable reasoning controls are available in that panel

#### Scenario: Touch opens one viewport-aware bottom sheet
- **WHEN** a touch user activates the configuration trigger
- **THEN** one bottom sheet opens over the tab bar within the current visual viewport
- **AND** focusing model search keeps the sheet operable above the software keyboard

#### Scenario: Search matches model identity fields
- **WHEN** the user enters text matching a model name, provider name, provider id, or model id with different letter casing
- **THEN** the corresponding model remains in the filtered result list
- **AND** the result count reflects the filtered inventory

#### Scenario: The model list goes on
- **WHEN** the list holds more than it shows
- **THEN** its lower edge fades until the reader has scrolled to its end
- **AND** the count above it is the number of models, without the agent-controlled choice

#### Scenario: The search narrows the list
- **WHEN** the user types in the model search
- **THEN** the picker keeps its height, so the search field does not move
- **AND** Enter chooses the first match and does nothing when there is none

#### Scenario: A model is chosen
- **WHEN** the user chooses a model
- **THEN** focus stays on that model and the list does not scroll
- **AND** the chosen model looks different from one the pointer rests on

#### Scenario: The picker is dismissed
- **WHEN** the picker is open on desktop or touch
- **THEN** its dismissing control is named "Close" on both, because every choice in it has already taken effect

#### Scenario: The user leaves the choice to the agent
- **WHEN** the conversation has no effective model and the user has staged one
- **THEN** the agent-controlled choice can be chosen again
- **WHEN** the conversation has an effective model, which a prompt without a model would keep
- **THEN** the picker says that a new conversation lets the agent choose

#### Scenario: Search has no matches
- **WHEN** no model matches the search text
- **THEN** the picker states that no models match
- **AND** it does not show empty provider groups

#### Scenario: Selection remains staged until the next prompt
- **WHEN** the user changes the model, mode, or reasoning and closes the picker
- **THEN** the composer trigger reflects the staged configuration
- **AND** the next prompt carries that configuration under the existing conversation configuration rules

#### Scenario: Current unavailable model remains honest
- **WHEN** a conversation reports a current model that is absent from the available inventory
- **THEN** the picker identifies that current model as unavailable
- **AND** it does not allow the unavailable value to be selected as a new override

#### Scenario: Undeclared configuration capability is absent
- **WHEN** the active agent does not declare model, mode, or reasoning support
- **THEN** the corresponding value and control are absent from the picker
- **AND** other declared configuration capabilities remain usable

#### Scenario: Picker focus is contained and restored
- **WHEN** the user opens the picker, navigates results with the keyboard, and dismisses it
- **THEN** focus remains within the open picker
- **AND** dismissal returns focus to the configuration trigger

### Requirement: Chat composer actions keep a stable responsive layout

The composer SHALL keep responsive configuration, status, Send, and separate Stop controls accessible, and Send and the configuration SHALL keep their place across lifecycle changes. Desktop rails and compact touch keyboard layouts SHALL retain their specified target, spacing, viewport, and safe-area behavior. Later fixed-delivery and fine-pointer desktop-density rules supersede earlier delivery-selector and comfortable desktop target geometry.

#### Scenario: Composer controls retain targets and stability across lifecycle and layout states
- **WHEN** composer controls are displayed, whether or not lifecycle, delivery-menu, panel dimensions or editing state changes
- **THEN** The Chat composer SHALL present context usage, one flexible configuration trigger, routine status, a persistent visible Send action, and, while a turn is live, a separate Stop action, subject to the compact touch layout below.
- **AND** A capability-gated delivery selector SHALL precede Send where supported.
- **AND** Send SHALL NOT become Stop while work runs.
- **AND** Each submission control SHALL have a target at least 44×44 CSS pixels with at least 8px separation from adjacent submission controls and a visible keyboard-focus indicator.
- **AND** Stop SHALL be absent when no turn is live, and SHALL show before Send, on its row, while one is.
- **AND** When Stop goes while it holds focus, focus SHALL move to the conversation, not to the page.
- **AND** Routine lifecycle changes and opening the delivery menu MUST NOT move or resize Send at unchanged panel dimensions and keyboard/editing state.

#### Scenario: A desktop panel narrows or widens, configuration truncates, or an actionable failure appears
- **WHEN** a desktop panel narrows or widens, configuration truncates, or an actionable failure appears
- **THEN** Wide desktop panels SHALL use one non-wrapping rail.
- **AND** At narrow desktop widths configuration, Stop and Send SHALL keep one rail, with context usage below it.
- **AND** No rail SHALL reserve room for a control that is absent.
- **AND** The configuration label SHALL truncate as needed, without shrinking submission targets or causing horizontal overflow.
- **AND** Resizing MAY switch the entire rail arrangement; individual desktop controls MUST NOT wrap independently.
- **AND** Actionable failures SHALL remain explanatory text outside the routine status footprint, without horizontally reordering the controls.
- **AND** Textarea autosizing remains independent of rail stability.

#### Scenario: Touch composition retains its compact contract at every text size
- **WHEN** the touch composer is displayed, including at enlarged text sizes
- **THEN** touch uses the compact composition contract below, including reachable primary controls at enlarged text sizes

#### Scenario: Touch software-keyboard or short landscape geometry activates the compact parent composer
- **WHEN** touch software-keyboard or short landscape geometry activates the compact parent composer
- **THEN** the composer SHALL instead use compact input and submission rows, retaining the current inline picker and primary actions, when the touch software-keyboard visual band is at most 450px, or a touch landscape band is at most 390px with width at least 600px
- **AND** Short touch headers SHALL omit the identity row.
- **AND** Parent-composer viewport handling SHALL keep the header and submission controls within the available visual band without scrolling the outer surface wherever measured physical minima fit; the physical-minimum exception in Desktop work shares measured panel space SHALL govern impossible enlarged bands.
- **AND** Transcript and dock body scrolling remain separate.
- **AND** Existing interaction-request answering behavior is unchanged.
- **AND** Hardware-keyboard editing SHALL retain the bottom safe-area inset without doubling it under a software keyboard.

#### Scenario: Routine lifecycle keeps trailing controls stationary
- **WHEN** a prompt moves through ready, sending, working, cancelling, and ready states at unchanged Chat-panel dimensions and keyboard/editing state
- **THEN** Send and the rail retain their dimensions and positions
- **AND** Stop shows only during live work and is unavailable during its cancellation request
- **AND** Stop neither appears nor goes while the user presses a control on the rail; it does so after the release

#### Scenario: Narrow desktop panel truncates configuration
- **WHEN** a desktop Chat panel is too narrow for one rail
- **THEN** the submission controls and the configuration stay on one non-wrapping row
- **AND** their minimum target sizes and separation are preserved without horizontal overflow
- **AND** the configuration label truncates to its available width

#### Scenario: Context usage does not displace the trailing action
- **WHEN** context usage becomes available or its displayed value changes
- **THEN** it does not move Send
- **AND** a change of its value does not change the number of action rows

#### Scenario: Failure remains explanatory
- **WHEN** sending, cancellation, or the active turn fails
- **THEN** Chat displays explanatory failure text
- **AND** the action rails keep their horizontal ordering

#### Scenario: Non-steering narrow composer stays compact
- **WHEN** an agent without steering is shown in a desktop composer at most 30rem wide
- **THEN** settings, status, Send and a live turn's Stop share one rail with no empty selector row

#### Scenario: Delivery choice explains its shortcuts and restores focus
- **WHEN** the delivery menu opens
- **THEN** its current choice has a visible check and the device-appropriate submit hint (Enter on desktop, Send / Ctrl+Enter on touch), and the other choice has Alt+Enter
- **AND** Escape restores the previously focused control, including the composer on touch
- **AND** the selector title explains Send's delivery and whether Enter submits or adds a newline, or why selection is disabled while idle
- **AND** busy Send's accessible name says Send as steer, Send to queue, or Queue message as appropriate
- **AND** enabled Send text has at least 4.5:1 contrast in light and dark themes

#### Scenario: Gap taps do not activate adjacent actions
- **WHEN** a touch lands in the gap between submission controls
- **THEN** no prompt or cancellation is sent, even if the browser attempts to retarget that tap

#### Scenario: An outside delivery-menu tap consumes activation
- **WHEN** a touch user taps outside the open delivery menu over an underlying Revert or other action
- **THEN** the menu closes without activating that action or altering the draft
- **AND** Escape retains its existing focus-restoration behavior

#### Scenario: Compact parent composer stays in the keyboard band
- **WHEN** loaded work is shown at 390px width with a 380px or 450px visual band, or at 844px landscape width with a 230px band
- **THEN** Send, delivery selection and Stop remain fully inside the band with their target sizes and gaps preserved
- **AND** with both cards collapsed at least 40% of that band remains available to the transcript wherever measured minimum headers, whole actions and composer physically permit it; expanded cards use the measured small-strip policy in Desktop work shares measured panel space, and insufficient short bands retain both headers

#### Scenario: Loaded hardware-keyboard portrait preserves conversation space
- **WHEN** the 390×844 touch parent composer is focused without a software keyboard, with 47px top and 34px bottom safe insets, workers and pending messages
- **THEN** with both cards collapsed the aggregate dock is capped at 24% of visual height and the transcript retains at least 40% of visual height in the standard-size layout; with either expanded, measured small-strip capacity replaces those percentages
- **AND** the composer respects the bottom safe inset and its submission controls remain reachable

### Requirement: Parent stop and worker stop have explicit separate effects

Parent Stop and worker Stop SHALL have separate verified scopes and truthful outcomes. Touch parent-stop and native shell removal SHALL require the specified confirmations; bounded stop receipts, race handling, and unavailable output SHALL never fabricate cancellation or retarget a newer occurrence.

Worker-stop receipts share backgrounding's retention bounds; expiry, eviction, adapter recreation or restart ends deduplication guarantees.

#### Scenario: Parent Stop is offered or invoked while V2 foreground and detached background work coexist
- **WHEN** parent Stop is displayed or invoked for V2 work, with or without current foreground execution or detached workers
- **THEN** For V2 background work, Chat SHALL distinguish parent interruption from stopping one verified worker.
- **AND** Parent Stop SHALL interrupt the current parent execution without explicitly waking pending input, leave held queue/steer behavior governed by the existing cancellation contract, and not stop detached workers.
- **AND** The UI SHALL explain that still-blocking foreground work can be cancelled by parent interruption and that future provider-owned worker notifications can wake the parent again.
- **AND** With no parent execution, parent Stop SHALL be absent rather than become a stop-all-workers action.

#### Scenario: A touch reader activates Stop parent while worker records exist
- **WHEN** a touch reader activates Stop parent while worker records exist
- **THEN** On touch, activating Stop parent with worker records SHALL first open an in-app scope explanation and confirmation.
- **AND** Cancelling SHALL make no cancellation request; confirmation SHALL recheck that the same parent still has live work before acting.
- **AND** Desktop parent-stop behavior and native cancellation scope remain unchanged.

#### Scenario: Worker Stop targets a verified task or races settlement, target reuse, or an ambiguous transport outcome
- **WHEN** Worker Stop targets a verified task or races settlement, target reuse, or an ambiguous transport outcome
- **THEN** Worker Stop SHALL resolve the selected task under its verified parent/workspace and target only that worker's native execution.
- **AND** A known stale, settled, uncertain, foreign, or unrelated task target SHALL be refused without redirecting the request to a newer child occurrence.
- **AND** while a worker-stop receipt is retained, retries return its retained outcome without redispatch; a transport-ambiguous dispatched outcome remains explicitly unknown and reconnect/reload does not replay it
- **AND** its default settled retention ends by 15 minutes, capacity eviction can end it sooner, and adapter recreation or process restart ends it entirely
- **AND** after receipt expiry, capacity eviction, adapter recreation or process restart, an identifier with no retained receipt may be handled as a new request
- **AND** An accepted interruption SHALL show pending stopping feedback until authoritative settlement; it SHALL NOT overwrite a confirmed completed result with stopped.
- **AND** Native effects on a worker's own blocking descendants remain provider semantics, not a new stop-all operation.

#### Scenario: Native shell Stop explains removal before activation and reports capture races truthfully
- **WHEN** native shell Stop is offered
- **THEN** the UI explains before activation that Stop removes the provider's shell record and output, output can become unavailable and the provider may report a failed result rather than cancellation
- **WHEN** the confirmed Stop removes the shell record, including a race with final capture or completion
- **THEN** removal acknowledgement or a missing output record alone does not establish a cancelled job
- **AND** Uatu SHALL preserve a confirmed completed result if capture and completion already won the race; if removal prevents the final capture and the provider reports error, it SHALL present failed with output-unavailable context rather than force completed or stopped.

#### Scenario: The reader opens, confirms, cancels, or presses Escape in shell-stop confirmation
- **WHEN** the reader opens, confirms, cancels, or presses Escape in shell-stop confirmation
- **THEN** Shell Stop SHALL use an in-app confirmation with Cancel initially focused.
- **AND** Escape SHALL cancel that confirmation without closing the child/output view, restore the invoking control or surviving equivalent, and send no mutation.
- **AND** Confirmation SHALL revalidate current task state before dispatch.

#### Scenario: Touch parent-stop confirmation explains detached work
- **WHEN** a touch user activates Stop parent with worker records present
- **THEN** the confirmation explains still-blocking work, continuing detached workers and possible later provider wakeup
- **AND** Cancel leaves work untouched while confirmation cancels only the same still-live parent execution

#### Scenario: Stop parent with mixed workers
- **WHEN** the parent has both still-blocking foreground children and detached background children and the user selects Stop parent
- **THEN** the parent is interrupted and foreground dependencies follow native cancellation semantics
- **AND** detached workers continue, stay inspectable, and held user input is not resumed by that stop

#### Scenario: Stop one detached child
- **WHEN** the user stops one verified running background child
- **THEN** only that child's execution is targeted and sibling detached workers are not interrupted
- **AND** the parent is not explicitly interrupted or resumed by Uatu

#### Scenario: Completion wins a stop race
- **WHEN** a completed worker result is confirmed before the requested interruption settles
- **THEN** its confirmed completed result remains completed rather than being overwritten with an optimistic stopped outcome

#### Scenario: Worker-stop response is lost upstream
- **WHEN** OpenCode may have applied a child interruption or shell removal but Uatu loses its response
- **THEN** Uatu retains an unknown receipt outcome within the bounded retention scope and reconciles state without an automatic mutation retry
- **AND** same-identifier retries while retained do not issue another interruption or removal

#### Scenario: Removal prevents a shell's final capture
- **WHEN** shell removal deletes its record/output before the plugin completes its result capture, including after the process has exited, and the provider reports error
- **THEN** the task shows failed with stop-request and output-unavailable context, not invented cancellation or success
- **AND** record deletion or a removal acknowledgement is not itself treated as a terminal job notification

#### Scenario: Shell result capture wins the removal race
- **WHEN** the provider has captured and confirmed a completed shell result before removal makes further output reads unavailable
- **THEN** the completed result is retained without an optimistic stopped outcome
- **AND** unavailable additional output is disclosed independently of the completed result

#### Scenario: Stop acknowledgement precedes settlement
- **WHEN** the provider acknowledges interruption before its cleanup and terminal notification finish
- **THEN** the task shows Stopping feedback and suppresses duplicate stop requests
- **AND** its final outcome follows confirmed provider evidence

#### Scenario: Old stop target has been superseded
- **WHEN** a stop references an old task and reconciliation already identifies a newer execution in that same child session
- **THEN** the stop is refused without interrupting the newer execution

#### Scenario: Late completion notification resumes a stopped parent
- **WHEN** OpenCode subsequently wakes the parent for a detached worker's notification after the user stopped an earlier parent turn
- **THEN** Chat shows that actual new parent activity without claiming that Stop permanently disabled future wakeups

### Requirement: Desktop density follows input capability and actual pane width

Compact desktop density SHALL follow selected UI mode, primary fine-pointer hover capability, and actual pane width. Composer, worker, and pending controls SHALL retain the specified compact target exceptions, metadata, and safe wrapping without altering comfortable/touch behavior.

These desktop target exceptions supersede the comfortable 44px target rules above.

#### Scenario: A fine-pointer desktop pane changes width while composer, worker, and pending controls are present
- **WHEN** composer, worker or pending controls are displayed in desktop or comfortable/touch mode, including at changing pane widths or input capabilities
- **THEN** Compact desktop density SHALL require selected desktop UI mode and a primary fine pointer with hover.
- **AND** Explicit touch/comfortable mode and touch-first hybrid devices SHALL retain existing comfortable targets.
- **AND** Composer actions SHALL use consistent 32px controls, one row where the actual pane fits; below 34rem context and the keyboard hint SHALL take a second row, retaining Attach, model/mode/effort, context, Send and a live turn's Stop.
- **AND** At actual work-pane widths of at least 40rem active worker rows SHALL align status, agent, task, model, cumulative tokens and a separate 28px Stop; narrower panes SHALL retain two lines without removing metadata.
- **AND** Pending actions SHALL be 32px with 4px/8px padding and independent 8px gaps, beside the message they belong to when they fit and below it otherwise.
- **AND** Delivery and Paused labels, edit/replacement safeguards and unknown receipts SHALL remain available.
- **AND** No hidden counts, success notices or replacement action menu SHALL be introduced.

#### Scenario: Resizing the pane on a desktop does not turn it into touch UI
- **WHEN** a fine-pointer desktop chat pane narrows inside a wide viewport
- **THEN** composer controls deliberately reflow and worker metadata uses two lines while Stop remains separate and reachable
- **AND** explicit comfortable mode retains its existing targets regardless of viewport width

#### Scenario: Desktop keyboard guidance uses fixed delivery
- **WHEN** steering/queueing is offered for an ordinary desktop message-field draft
- **THEN** visible Enter and Alt+Enter hints SHALL state steer and queue respectively, ignoring legacy saved delivery choices
- **AND** idle or non-choice drafts SHALL show ordinary send/newline guidance without changing pointer hold timing

### Requirement: Conversation file references navigate through UatuCode safely

Workspace-relative file references in assistant content or normalized file-change activity SHALL offer Preview navigation for targets within watched roots and reveal supplied lines on activation. Desktop navigation MUST NOT hide, collapse or resize a Chat beside Preview; a Chat covering Preview and touch Chat SHALL give way to it, and Back SHALL return to the conversation. Outside-root absolute paths, traversal attempts and unresolved targets MUST NOT become navigable workspace links.

#### Scenario: A user activates a file reference in assistant content or normalized file-change activity
- **WHEN** assistant content or normalized file-change activity displays a file reference, or the user activates it
- **THEN** Workspace-relative file references in assistant content or normalized file-change activity SHALL offer navigation to the corresponding UatuCode document preview when the target is within the watched roots.
- **AND** Activating such a reference SHALL open the document in Preview and reveal the referenced line when supplied; in desktop mode this MUST NOT hide, collapse, or resize a Chat panel beside Preview, one that covers Preview SHALL give way to it, and in touch mode it SHALL switch to the Preview tab.
- **AND** Absolute paths outside the watched roots, traversal attempts, and unresolved targets MUST NOT be exposed as navigable workspace links.

#### Scenario: Assistant references a watched source line
- **WHEN** assistant content references `src/app.ts:42` and that file is in the watched workspace
- **THEN** activating the reference opens that document in Preview at line 42
- **AND** in a desktop window with room for both, the conversation remains visible beside it

#### Scenario: Back from a file opened in touch mode
- **WHEN** a reference opened in touch mode brought Preview forward and the reader goes back
- **THEN** Chat is in front again at the conversation, also when the document was already the one shown
- **AND** going forward again brings Preview with the file

#### Scenario: Back from a file opened in a narrow desktop window
- **WHEN** a reference opened from a Chat that covered Preview brought Preview forward and the reader goes back
- **THEN** Chat covers Preview again at the place in the conversation the reader left, with keyboard focus in Chat
- **AND** going forward again brings Preview with the file

#### Scenario: Outside path is not navigable
- **WHEN** provider output references an absolute path outside every watched root or contains traversal outside the workspace
- **THEN** Chat renders it as inert text rather than a UatuCode navigation action

### Requirement: Structured questions follow OpenCode custom-answer semantics

Structured questions SHALL enable custom answers unless OpenCode explicitly disables them. The UI-only custom choice SHALL submit trimmed user text, combine correctly with selection modes, and retain its draft during temporary deselection.

#### Scenario: A live or recovered structured question reports or omits the custom flag
- **WHEN** a live or recovered structured question reports or omits the custom flag
- **THEN** For every structured question, Chat SHALL support a custom answer unless OpenCode explicitly reports `custom === false`.
- **AND** An omitted `custom` value MUST enable custom answers for both live question announcements and pending questions recovered from OpenCode.
- **AND** An explicit false value MUST suppress the custom-answer choice.

#### Scenario: Custom-answer support exposes a choice before selection or entry
- **WHEN** a question supports custom answers, including before the user selects or enters one
- **THEN** Chat SHALL append a UI-only choice labelled "Type your own answer" to the provider's options.
- **AND** Selecting that choice SHALL reveal a text input, and a click or tap on it SHALL focus that input.
- **AND** The synthetic label MUST NOT be submitted to OpenCode.
- **AND** Chat SHALL trim the entered text and submit the non-empty result as an ordinary string in that question's answer array.

#### Scenario: The user combines or deselects custom input in single-select or multi-select questions
- **WHEN** the user combines or deselects custom input in single-select or multi-select questions
- **THEN** For a single-select question, the custom choice SHALL be mutually exclusive with provider options.
- **AND** For a multi-select question, it SHALL be selectable alongside provider options and its entered text SHALL be appended as one additional answer string.
- **AND** Deselecting the custom choice SHALL hide its input and exclude its text from submission, but MUST preserve the text while the pending question remains mounted so selecting it again restores the draft.

#### Scenario: Omitted custom flag enables a custom choice
- **WHEN** OpenCode asks a question without a `custom` field
- **THEN** Chat shows a "Type your own answer" choice
- **AND** this behavior is the same for a live announcement and a recovered pending question

#### Scenario: Explicit false suppresses custom answers
- **WHEN** OpenCode asks a question with `custom === false`
- **THEN** Chat does not show a custom-answer choice or input
- **AND** only provider options can satisfy that question

#### Scenario: Selecting custom reveals its input
- **WHEN** the user selects "Type your own answer"
- **THEN** its text input becomes visible, and receives focus when the choice was clicked or tapped
- **AND** an arrow key that passes the choice shows the input and leaves focus in the group, until Enter or typed text, which begins the answer, moves it into the input
- **AND** the question remains unanswered until that input contains non-whitespace text

#### Scenario: Single-select custom answer is submitted as text
- **WHEN** the user selects the custom choice, enters text, and confirms a single-select question
- **THEN** OpenCode receives the trimmed entered text as the question's one answer string
- **AND** it does not receive the synthetic choice label

#### Scenario: Multi-select combines options and custom text
- **WHEN** the user selects provider options and the custom choice in a multi-select question, enters text, and confirms
- **THEN** the answer array contains the selected provider labels and the trimmed custom text
- **AND** the synthetic choice label is absent

#### Scenario: Custom draft survives temporary deselection
- **WHEN** the user types a custom answer, deselects the custom choice, and selects it again while the request remains pending
- **THEN** the typed draft is restored
- **AND** the draft is omitted from any answer submitted while the custom choice is deselected

#### Scenario: Streaming preserves an unfinished custom answer
- **WHEN** conversation updates arrive while the user is typing a custom answer in a pending question
- **THEN** the selected custom choice, input visibility, focusable control, and typed draft remain intact

### Requirement: Chat lets the user choose how hard the model reasons

Where supported, Chat SHALL offer the selected model's advertised reasoning variants as a remembered per-conversation prompt configuration. Models without variants and agents without the capability SHALL expose no control.

#### Scenario: A user selects reasoning for the next prompt on a model with or without advertised variants
- **WHEN** Chat displays reasoning configuration for an agent and a model, with or without advertised variants, or the user selects a variant
- **THEN** Chat SHALL let the user choose how hard the selected model reasons, from the named ways of thinking that model advertises — such as thinking harder or faster — where the agent declares the reasoning-variant capability.
- **AND** The choice SHALL be scoped to how a prompt runs, sent with the prompt rather than changing the model, and SHALL be remembered per conversation as the model choice is.
- **AND** A model that advertises no such ways offers no choice, and where the capability is undeclared the control is absent rather than shown empty.

#### Scenario: A model's reasoning variants are offered and sent
- **WHEN** the selected model advertises reasoning variants and the user chooses one
- **THEN** the choice is presented as how the prompt runs, not as a different model
- **AND** the next prompt is sent with that variant
- **AND** the choice is remembered for the conversation

#### Scenario: A model without variants offers no reasoning control
- **WHEN** the selected model advertises no reasoning variants
- **THEN** no reasoning control is shown for it

#### Scenario: An unknown variant is refused
- **WHEN** a prompt is sent with a variant the selected model does not advertise
- **THEN** the server refuses it rather than forwarding it

#### Scenario: The control is absent when the capability is undeclared
- **WHEN** the agent does not declare the reasoning-variant capability
- **THEN** no reasoning control appears
- **AND** the capabilities the agent does declare are unaffected

#### Scenario: The model changes after a reasoning level was chosen
- **WHEN** a reasoning level is in force and the user picks another model that offers the same level
- **THEN** the level is kept for the next prompt
- **WHEN** the new model does not offer it
- **THEN** the picker says beside Reasoning which level no longer applies and because of which model, and announces it
- **AND** the level returns with the next model picked that offers it, unless the user chose another level or sent a message in between

### Requirement: Users can attach images to a prompt

Where image attachments are supported, the composer SHALL accept paste, drop, and visible file-picker intake, display removable thumbnails, and submit them with or without text. Unsupported files and bound violations SHALL preserve the draft; model limitations SHALL remain discoverable.

#### Scenario: A user pastes, drops, or selects a supported image and submits with or without text
- **WHEN** the user pastes, drops or selects a supported image, or submits pending images with or without text
- **THEN** The Chat composer SHALL accept image attachments in the image formats the agent supports (PNG, JPEG, GIF, WebP) through three intakes: pasting from the clipboard, dragging onto the composer, and an explicit attach control backed by a file picker.
- **AND** The attach control SHALL be visible without hover or keyboard affordances, so touch-only devices can attach images.
- **AND** Pending attachments SHALL be presented at the composer as thumbnails, each removable before send, and SHALL be submitted with the composer text as one message.
- **AND** Text is not a precondition: a message with attachments and no text SHALL be submittable, because the agent accepts image-only prompts.

#### Scenario: A paste contains text and images, or an intake has an unsupported type or exceeds a bound
- **WHEN** a paste contains text and images, or an intake has an unsupported type or exceeds a bound
- **THEN** A paste that carries both text and images SHALL keep both: the text enters the composer and the images become pending attachments.
- **AND** Files of an unsupported type SHALL be refused with a visible explanation, without altering the draft text or the attachments already pending.
- **AND** The number of attachments per message and the size per attachment SHALL be bounded; an intake that would exceed a bound SHALL be refused with a visible explanation, leaving the draft and already-pending attachments unchanged.

#### Scenario: The agent attachment capability or selected model's image support changes
- **WHEN** the agent attachment capability or selected model's image support changes
- **THEN** The attach intakes SHALL be presented only when the agent declares the capability behind them, consistent with the existing capability-gating rule.
- **AND** When the agent declares the capability but the selected model does not report image input support, the attach control SHALL remain visible but inactive with an explanation naming the model as the reason, because switching models changes the answer and a hidden control would make that change undiscoverable.

#### Scenario: Pasting an image stages a pending attachment
- **WHEN** the user pastes clipboard content containing an image into the composer
- **THEN** the image appears as a removable thumbnail at the composer
- **AND** any text in the same paste enters the draft unchanged

#### Scenario: Dropping an image on the composer stages it
- **WHEN** the user drags an image file onto the composer and drops it
- **THEN** the image appears as a removable thumbnail at the composer
- **AND** the draft text is unchanged

#### Scenario: The attach control opens a file picker
- **WHEN** the user activates the attach control and picks a supported image
- **THEN** the image appears as a removable thumbnail at the composer

#### Scenario: A pending attachment can be removed before send
- **WHEN** the user removes a pending attachment's thumbnail
- **THEN** the attachment is not part of the next submission
- **AND** the draft text and other pending attachments are unchanged

#### Scenario: An unsupported file type is refused
- **WHEN** the user pastes, drops, or picks a file that is not a supported image format
- **THEN** the file is refused with a visible explanation
- **AND** the draft and pending attachments are unchanged

#### Scenario: An intake beyond the bounds is refused
- **WHEN** an intake would exceed the per-message attachment count or per-attachment size bound
- **THEN** the excess is refused with a visible explanation
- **AND** the draft and already-pending attachments are unchanged

#### Scenario: Attach affordances are absent without the capability
- **WHEN** the agent does not declare the attachments capability
- **THEN** no attach control, paste intake, or drop intake for images is offered

#### Scenario: A model without image support inactivates the control
- **WHEN** the agent declares the attachments capability but the selected model does not report image input support
- **THEN** the attach control is visible but inactive, with an explanation naming the model
- **AND** paste and drop intakes for images are refused with the same explanation
- **AND** pressing the control shows that explanation at the composer, with the advice to choose another model, until a model that sees images is chosen or the next message is sent
- **AND** assistive technology hears the control as unavailable
