## ADDED Requirements

### Requirement: Another size of the Preview leaves the text being read in place
When anything but the reader's scrolling gives the Preview another width or height, the text at the top of its visible document SHALL stay at the same place on screen, in Rendered, Source, Diff and both panes of Both. The place SHALL come from the reader's own scrolling, never from where a reflow left them, so repeated changes do not add up. The reader's scroll SHALL win at any moment, and a document at its top SHALL stay there.

#### Scenario: Chat opens and closes, again and again
- **WHEN** the reader is at a heading in the middle of a long document and opens and closes Chat six times, with or without a docked outline
- **THEN** the heading is within 3 px of where it was after each step

#### Scenario: Every other cause
- **WHEN** the sidebar, the terminal at either dock, the outline, the window, a split or the text size changes the Preview's size, or a divider beside it is dragged
- **THEN** the heading, or the line of a paragraph the reader is in the middle of, stays in place, in each frame of a drag

#### Scenario: Late layout
- **WHEN** a diagram or an image above the text gets its size after the reader has scrolled
- **THEN** the text stays in place
- **WHEN** a panel opens during the jump to a heading
- **THEN** the jump ends at that heading

#### Scenario: Too short to scroll that far
- **WHEN** the reader is near the end and a much wider Preview makes the document too short for their place, and the Preview then gets its width back
- **THEN** the text they were reading is where it was

#### Scenario: The panes of Both
- **WHEN** Chat opens beside Both with its panes scrolled
- **THEN** each pane keeps the text at its own top, and linked scrolling moves neither

### Requirement: A match or heading in view stays in view in a lower Preview
While the reader has the current search match, or the heading they last jumped to, in view, a change that makes the Preview less high SHALL keep it in view, by the least scrolling that shows it.

#### Scenario: A split takes half the height
- **WHEN** a match is visible in the lower half of the Preview on a tablet and the reader turns the split on
- **THEN** the match is whole in the Preview pane

#### Scenario: The reader has scrolled on
- **WHEN** the match is out of view before the Preview's height changes
- **THEN** the text at the top stays, and the match is not brought back

### Requirement: Focus in the pinned header keeps the reading position
Moving the keyboard focus to a control in the pinned preview header, its view options or the find bar SHALL NOT scroll the document: they are in view already.

#### Scenario: Tab through the header
- **WHEN** the reader has scrolled down a document or a diff and presses Tab from one header control to the next
- **THEN** the document does not move

### Requirement: The preview's effective scroll container is resolved at each use

One shared resolver SHALL select the actual preview scroll container at each use for current UI mode and layout, including viewport scrolling in touch mode and the rendered pane in split layout.

#### Scenario: Each scroll use resolves the current layout's container
- **WHEN** any caller needs the preview scroll container, on initial use or after a layout or UI-mode change
- **THEN** The system SHALL resolve, at each use, the element that actually scrolls the preview for the current layout and UI mode, rather than capturing a scroll container once at module load.
- **AND** In the desktop layout, at every width, the effective container SHALL be the preview shell.
- **AND** In touch mode — where the shell is laid out `overflow: visible` and the page scrolls instead — the effective container SHALL be the document's viewport scroller.
- **AND** In split layout the rendered pane, which is its own scroll container, SHALL remain the effective container for content inside it.
- **AND** Exactly one resolver SHALL serve every caller, so that no call site re-derives the rule and none can drift from it.

#### Scenario: Desktop single layout resolves to the preview shell

- **WHEN** the effective scroll container is resolved in desktop mode at any width
- **THEN** it is the preview shell, matching the element every desktop scroll path already targets

#### Scenario: Touch mode resolves to the viewport scroller

- **WHEN** the effective scroll container is resolved with `data-ui-mode="touch"` on the document element
- **THEN** it is the document's viewport scroller, because the preview shell does not scroll in that mode

#### Scenario: A narrow desktop window keeps the preview shell

- **WHEN** a desktop window is narrowed past 900px or widened again with a document open
- **THEN** the effective scroll container is the preview shell throughout, and the page does not scroll

#### Scenario: A live mode switch is reflected without a reload

- **WHEN** the user switches between touch and desktop mode with a document open
- **THEN** the next resolution returns the newly correct container, and subsequent scrolls act on it

## MODIFIED Requirements

### Requirement: Every reveal-and-scroll path SHALL target the effective scroll container

Every preview reveal-and-scroll path SHALL act observably on the effective scroll container and measure reveal geometry against its visible scrollport. Resolving a non-scrolling element SHALL be treated as a defect.

#### Scenario: Find, project-search reveal, outline, anchor, fragment, document-switch, or hash-only-back navigation scrolls the preview
- **WHEN** find, project-search reveal, outline, anchor, fragment, document-switch, or hash-only-back navigation scrolls the preview
- **THEN** Every path that scrolls the preview to a position SHALL act on the effective scroll container, and SHALL have an observable effect in every layout and UI mode.
- **AND** The paths so bound are: find-bar match navigation, the externally supplied highlight-and-reveal that project search uses, outline entry jumps, in-page anchor clicks, the fragment scroll after a cross-document navigation, and the scroll-to-top on a document switch or on a hash-only back navigation.
- **AND** Reveal geometry SHALL be computed against the container's visible scrollport rather than its full content box, so that the "already in view" test and the reveal offset stay correct when the container is the viewport scroller.
- **AND** A scroll request that resolves to a non-scrolling element is a defect, not a no-op.

#### Scenario: A search result scrolls to its match in touch mode

- **WHEN** the user activates a Search pane result in touch mode and the matched text is present in the current view
- **THEN** the view scrolls to the match and the match is highlighted, exactly as it is in desktop mode

#### Scenario: Find navigation scrolls in touch mode

- **WHEN** the find bar is open in touch mode with matches below the fold and the user advances to the next match
- **THEN** the view scrolls to bring that match into view and marks it current

#### Scenario: A match already in view is not re-scrolled

- **WHEN** the revealed match is already fully visible within the scrollport and, for a project-search result, not in its lowest fifth
- **THEN** the scroll position does not change

#### Scenario: Opening a document lands at the top in touch mode

- **WHEN** the user picks a different document in touch mode while scrolled part-way down the previous one
- **THEN** the new document is shown from its top rather than at the previous scroll offset

#### Scenario: Hash-only back returns to the top in touch mode

- **WHEN** the user has followed an in-page anchor in touch mode and presses the browser back button to a fragment-less URL
- **THEN** the view scrolls to the top of the same document without reloading it

#### Scenario: Desktop scroll behavior is unchanged

- **WHEN** any of these paths runs in the desktop layout, at any width
- **THEN** it scrolls the preview shell, not the page

### Requirement: Viewport observation SHALL express the effective container in the observing API's own terms

Preview visibility observation SHALL obtain its container from the shared resolver and translate it to the observing API's root semantics. Viewport scrolling MUST use the implicit viewport root; root-bound observation SHALL restart only unfinished work after container changes.

#### Scenario: Visibility observation uses the current API root
- **WHEN** preview content visibility is observed in an element-scrolling or page-scrolling layout, including after a UI-mode change
- **THEN** A feature that observes whether preview content is at or near the visible region SHALL obtain the effective scroll container from the single shared resolver and translate it into the form its observation API requires, rather than deriving a container of its own.
- **AND** Deriving one by asking whether an element has a scrolling overflow value is specifically forbidden: an element can carry such a value while the viewport is what actually scrolls, and the resulting box tracks the document rather than the visible region.
- **AND** Where the API distinguishes an element root from the implicit viewport root, the viewport scroller SHALL be expressed as the implicit root and never as an element — neither the document element nor the body element, whose boxes are pinned to the document origin and so cease to describe the visible region as soon as the page is scrolled.
- **AND** Passing either clips content permanently out of the observed region rather than deferring it, so content below the first screenful is never reported and never acted on.
- **AND** Where such an API fixes its root when observation begins, observation SHALL be re-established whenever the effective container changes — on a UI-mode switch in particular — and re-establishing it SHALL be limited to content that has not yet been acted on, so work already completed is not repeated.

#### Scenario: Page-scrolling layouts observe against the visible region

- **WHEN** viewport observation is set up in a layout where the page scrolls rather than an element, as in touch mode
- **THEN** the observation uses the implicit viewport root
- **AND** content far outside the visible region is not reported as visible
- **AND** that content is reported as visible once the page is scrolled to it, at any distance down the document

#### Scenario: Element-scrolling layouts observe against the scrolling element

- **WHEN** viewport observation is set up in the desktop layout, where the preview shell scrolls, or in split layout, where the rendered pane scrolls
- **THEN** the observation uses that element as its root
- **AND** an ahead-of-viewport margin expands the region that element clips, rather than being inert

#### Scenario: Observation is re-established after a UI-mode switch

- **WHEN** the user switches between touch and desktop mode while content is still being observed
- **THEN** observation is rebuilt against the newly effective container
- **AND** only content not yet acted on is re-observed

#### Scenario: One resolver serves scroll-position and observation callers alike

- **WHEN** a new caller needs to know what the preview scrolls against, for any purpose
- **THEN** it obtains the answer from the shared resolver rather than inspecting computed styles itself
- **AND** a layout that hands scrolling to a different element requires no change at that call site

### Requirement: Sticky-header clearance SHALL apply to the element that scrolls

The top inset that keeps a revealed target clear of the sticky preview header SHALL be reserved on whichever element is the
effective scroll container, so that browser-driven scrolling (`scrollIntoView`,
fragment navigation) and the find reveal's own offset math both honour it in
every layout and UI mode. Where a host adds a further inset — the desktop
titlebar inset — the reservation SHALL continue to include it.

#### Scenario: An outline jump clears the sticky header in touch mode

- **WHEN** the user taps an outline entry in touch mode
- **THEN** the heading is scrolled fully into view below the sticky preview header, not underneath it

#### Scenario: An in-page anchor click clears the sticky header in touch mode

- **WHEN** the user taps an in-page anchor in touch mode
- **THEN** the target element is scrolled fully into view below the sticky preview header

#### Scenario: The desktop titlebar inset is still included

- **WHEN** a target is revealed in the desktop host, where the titlebar inset adds to the reservation
- **THEN** the target clears both the titlebar inset and the sticky header, as it did before

## REMOVED Requirements

### Requirement: The preview's effective scroll container is resolved per use
**Reason**: Replaced, because a narrow desktop window no longer scrolls the page.
**Migration**: See "The preview's effective scroll container is resolved at each use", which has the same rule for the remaining layouts.
