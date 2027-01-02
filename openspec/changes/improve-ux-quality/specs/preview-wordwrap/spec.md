## MODIFIED Requirements

### Requirement: Preview exposes a shared Wrap toggle in the preview toolbar

The preview header SHALL show one Wrap button, last of the view options, using the toolbar's control vocabulary, not a bare checkbox, and exposing its pressed state accessibly. Wrap SHALL be visual only: on soft-wraps the active view; off restores horizontal scrolling, without changing underlying newlines or copied text.

#### Scenario: Wrap uses the existing toolbar button vocabulary
- **WHEN** Source or Diff displays long lines with Wrap off
- **THEN** one Wrap button appears among the view options, styled like the other toolbar controls rather than a bare checkbox
- **AND** its accessible pressed state (e.g. `aria-pressed`) is off
- **WHEN** the reader activates it
- **THEN** its pressed state becomes on and the lines wrap visually without inserting newlines into the underlying content

#### Scenario: Wrap toggle is present for a wrappable view
- **WHEN** the user is in Source view or Diff view for a document
- **THEN** a Wrap toggle is visible in the preview header
- **AND** the toggle exposes its current on/off state to assistive technology

#### Scenario: Turning Wrap on soft-wraps the active view
- **WHEN** the user activates the Wrap toggle while long lines are present
- **THEN** long lines wrap within the available width
- **AND** the horizontal scrollbar for those lines is no longer required

#### Scenario: Turning Wrap off restores horizontal scrolling
- **WHEN** the user deactivates the Wrap toggle
- **THEN** long lines no longer wrap and scroll horizontally as before

#### Scenario: Wrap does not alter copied text
- **WHEN** Wrap is on and the user copies wrapped content
- **THEN** the copied text matches the unwrapped content (no inserted line breaks at wrap points)

### Requirement: Wrap toggle is hidden where wrapping is not meaningful

The Wrap toggle SHALL NOT appear in Rendered (Markdown / AsciiDoc body)
view. It SHALL appear in Both, side by side or stacked, where
it wraps the Source pane. Its visibility SHALL follow the active view using the same mechanism
that hides unsupported view-mode segments.

#### Scenario: Hidden in Rendered view
- **WHEN** Rendered is the chosen view
- **THEN** no Wrap toggle is shown in the preview header

#### Scenario: Shown again when returning to a wrappable view
- **WHEN** the user switches from Rendered to Source or Diff
- **THEN** the Wrap toggle reappears, set as that kind of file is

#### Scenario: Shown in the split layouts
- **WHEN** the layout is Side by side or Stacked
- **THEN** the Wrap toggle is shown
- **AND** activating it wraps the lines of the Source pane

## ADDED Requirements

### Requirement: Prose wraps by default and code does not

Until the reader has chosen, Markdown, AsciiDoc and plain text SHALL wrap in Source, Both and Diff at any width, and code SHALL NOT. The reader's choice SHALL be kept for prose and for code apart, each persisted to `localStorage` under a key of its own, re-applied on reload and used for every file of that kind. Toggling Wrap MUST update the view in place from loaded content.

#### Scenario: First visit
- **WHEN** a Markdown file and then a code file are shown in Source on a fresh `localStorage`, in a wide window or on a phone
- **THEN** the Markdown lines wrap and the toggle shows Wrap as on
- **AND** the code's long lines scroll sideways with the toggle off

#### Scenario: A choice for code leaves prose alone
- **WHEN** the reader turns Wrap on for a code file and off for a Markdown file
- **THEN** every other code file wraps and every other prose file does not, also after a reload

#### Scenario: Toggling Wrap re-applies in place
- **WHEN** the user toggles Wrap while a document is displayed
- **THEN** the active view updates in place
- **AND** no new document fetch is made and no empty-preview flash occurs

#### Scenario: One choice spans Source, Both and Diff
- **WHEN** the user turns Wrap on in Source view
- **AND** switches to Diff or Both for the same or another file of that kind
- **THEN** its lines are also wrapped there without a second toggle

## REMOVED Requirements

### Requirement: Wrap is a single global preference, persisted and default off

**Reason**: Prose reads badly unwrapped and code badly wrapped, and one shared choice could not serve both.

**Migration**: `Prose wraps by default and code does not` replaces it. A stored choice carries over to code.
