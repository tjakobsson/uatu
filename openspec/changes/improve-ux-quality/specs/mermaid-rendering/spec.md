## MODIFIED Requirements

### Requirement: Mermaid diagrams render lazily, one at a time, with rendered-SVG reuse

Mermaid diagram rendering SHALL be deferred until a diagram approaches the viewport (observed with a generous ahead-of-viewport margin) instead of rendering every diagram at document mount. Diagrams that never come near the viewport MUST NOT invoke the mermaid renderer, except the diagram an open fullscreen viewer shows, which SHALL render without waiting to approach the viewport. Queueing, SVG reuse, reachability, and document ownership SHALL follow the scoped rules below.

#### Scenario: Lazy observation follows the effective scroll container in every layout
- **WHEN** a document is mounted or its UI mode changes during the session
- **THEN** deferral MUST be recoverable in every layout: every mounted diagram SHALL render once scrolled to, never remaining permanently un-rendered
- **AND** viewport observation SHALL use the preview's effective scroll container from the single shared resolver, expressed as the container element for element scrolling or the implicit viewport root for page scrolling
- **AND** lazy-rendering machinery MUST NOT derive its own scroll container
- **AND** since observer roots are fixed at observation start, a UI-mode change SHALL re-establish observation only for unrendered diagrams; already-rendered diagrams MUST NOT be reset to source or re-rendered, since the theme has not changed

#### Scenario: Eligible diagrams render incrementally without destabilizing reading
- **WHEN** multiple diagrams become eligible together
- **THEN** they SHALL render through one queue in document order, one diagram per pass, yielding to the browser's paint cycle between passes so the batch never blocks the main thread as one unit
- **AND** a diagram within half a window of what is visible SHALL come first, and one further off SHALL wait while the reader scrolls

#### Scenario: Drawn before the reader arrives
- **WHEN** a document rests at its top with a diagram within three windows below
- **THEN** the diagram is drawn there, and scrolling to it neither stalls nor moves the text

#### Scenario: A drawing replaces its slot above the reader
- **WHEN** a diagram above what the reader reads is drawn and is not as high as its slot was
- **THEN** the text they read stays where it is on screen

#### Scenario: Unrendered diagram slots reserve pending placeholders
- **WHEN** a mounted diagram has not yet rendered
- **THEN** its slot SHALL reserve a minimum placeholder height to stabilize scroll position and SHALL look like a pending diagram rather than broken content
- **AND** a diagram this browser has drawn before SHALL reserve the height of that drawing in the present column. Sizes are kept under a hash of the source, never with its text

#### Scenario: Viewport observation is unavailable
- **WHEN** the environment does not support viewport observation
- **THEN** all diagrams SHALL still render through the yielding queue

#### Scenario: Document changes invalidate superseded queued diagrams
- **WHEN** the previewed document changes
- **THEN** the queue SHALL be invalidated, abandoning superseded pending diagrams instead of rendering them into the new preview

#### Scenario: Every rendered diagram uses bounded source-and-theme cache reuse
- **WHEN** a diagram is rendered
- **THEN** SVGs SHALL be reused from an in-memory, size-bounded cache keyed by source text and active theme inputs; a cache hit MUST NOT invoke the mermaid renderer

#### Scenario: Invalid-source render failures are not cached
- **WHEN** a Mermaid render attempt fails because its source is invalid
- **THEN** the failed render MUST NOT be cached, so corrected source re-renders

#### Scenario: Off-screen diagrams do not render at mount
- **WHEN** a document containing many Mermaid diagrams is mounted and most diagrams are far below the viewport
- **THEN** only diagrams at or near the viewport, and the one an open fullscreen viewer shows, render initially
- **AND** the other far-off-screen diagrams have not invoked the mermaid renderer

#### Scenario: The diagram an open viewer shows renders while off-screen
- **WHEN** the fullscreen viewer shows a document's diagram and an edit to the document moves that diagram far below the viewport
- **THEN** that diagram renders without being scrolled to, and the viewer shows its re-render
- **AND** the other far-off-screen diagrams remain pending placeholders

#### Scenario: The renderer is ready before the first diagram is near
- **WHEN** a document whose diagrams are all far below the viewport is mounted and the browser is idle
- **THEN** the mermaid library MAY be loaded ahead of the first diagram
- **AND** no diagram renders until it approaches the viewport

#### Scenario: Off-screen diagrams stay deferred in touch mode
- **WHEN** a document containing many Mermaid diagrams is mounted with `data-ui-mode="touch"` on the document element, where the preview shell does not scroll and the page does
- **THEN** diagrams far below the visible screen, other than one an open fullscreen viewer shows, remain pending placeholders
- **AND** the deferral matches what the same document produces in the desktop layout

#### Scenario: Scrolling reveals and renders pending diagrams
- **WHEN** the user scrolls toward un-rendered diagram placeholders
- **THEN** those diagrams render as they approach the viewport
- **AND** rendering proceeds one diagram at a time with paint yields between diagrams

#### Scenario: Every diagram in a page-scrolling layout is reachable by scrolling
- **WHEN** a document with many Mermaid diagrams spread far down the page is mounted in a layout where the page scrolls rather than an element, as in touch mode
- **AND** the user scrolls through the whole document
- **THEN** every diagram in the document renders
- **AND** none is left a pending placeholder at any distance below the initial screen

#### Scenario: A live UI-mode switch re-establishes observation
- **WHEN** the user switches between touch and desktop mode with a document open and diagrams still pending
- **THEN** subsequent scrolling renders those pending diagrams as they approach the viewport of the newly effective scroll container
- **AND** diagrams that had already rendered are neither reset to their source nor re-rendered

#### Scenario: Placeholders reserve space
- **WHEN** a diagram has not yet rendered
- **THEN** its slot occupies a non-zero reserved height in the document flow
- **AND** the slot is visually identifiable as a pending diagram

#### Scenario: Revisiting a document reuses rendered SVGs
- **WHEN** a diagram with unchanged source and theme was rendered earlier in the session
- **AND** the same diagram is mounted again (revisit, view toggle, or duplicate diagram in another document)
- **THEN** the cached SVG is reused and the mermaid renderer is not invoked for it

#### Scenario: A theme change does not serve stale SVGs
- **WHEN** the active Mermaid theme inputs change
- **AND** a previously rendered diagram is mounted again
- **THEN** the diagram re-renders under the new theme instead of reusing the old SVG

#### Scenario: A corrected invalid diagram re-renders
- **WHEN** a diagram fails to render due to invalid source
- **AND** a live reload delivers corrected source for that diagram
- **THEN** the corrected diagram renders (the failed render was not cached)

#### Scenario: Switching documents abandons the pending queue
- **WHEN** the user switches to another document while diagrams from the previous document are still queued
- **THEN** the superseded queue entries are abandoned
- **AND** no stale diagram renders into the new document's preview
