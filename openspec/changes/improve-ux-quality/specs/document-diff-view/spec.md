## MODIFIED Requirements

### Requirement: Diff view honors the Wrap choice

Pierre-path Diff SHALL honor the Wrap choice for its file's kind of text through the library's line-overflow mode, preserve correct line numbers, and rerender Wrap changes in place from cached payload without network or full reload.

#### Scenario: Wrap configures Pierre without imposing behavior on fallbacks
- **WHEN** that Wrap choice is applied to a Pierre diff
- **THEN** long lines SHALL wrap when on and scroll horizontally when off, with the library's per-line numbers correct in both modes
- **WHEN** Wrap is toggled
- **THEN** active Diff MUST rerender from cached payload without network round-trip or full document reload
- **AND** state-card and lightweight large-diff fallback paths, which do not use the library line renderer, MAY show no visible Wrap effect

#### Scenario: Wrap on wraps diff lines
- **WHEN** the diff renders via the Pierre path and Wrap is on for that kind of text
- **THEN** long diff lines wrap within the available width
- **AND** the library's line numbers remain correct

#### Scenario: Wrap off scrolls diff lines horizontally
- **WHEN** the diff renders via the Pierre path and Wrap is off for that kind of text
- **THEN** long diff lines scroll horizontally rather than wrapping

#### Scenario: Toggling Wrap re-renders the diff in place
- **WHEN** a diff is rendered via the Pierre path and the user toggles Wrap
- **THEN** the active diff re-renders with the new wrap mode using the cached payload
- **AND** no new fetch is made against the document-diff endpoint

### Requirement: Diff view degrades gracefully in non-git, unchanged, and binary cases

When the reader chooses Diff for a file that is `unsupported-no-git`, `unchanged`, or `binary`, Diff SHALL replace diff content with one explanatory muted preview-body card, without loading or invoking `@pierre/diffs`, and SHALL keep Diff selected. Without Git history or changes, the card SHALL offer **Show document**.

#### Scenario: State cards explain the exact non-text outcome
- **WHEN** the active file returns a non-text diff kind
- **THEN** `unsupported-no-git` MUST identify no Git history; `unchanged` MUST identify no changes against the resolved base and SHALL display that ref; `binary` MUST identify a changed binary and SHALL display the ref
- **AND** the Diff segment SHALL remain selected so leaving requires no toggle reactivation

#### Scenario: Non-git workspace shows a muted "no git history" card
- **WHEN** the active Diff view targets a file whose watched root is not in a git repository
- **THEN** the preview body shows a muted card stating that no git history is available
- **AND** the `@pierre/diffs` library is not loaded for that render
- **AND** the Diff segment remains the active view

#### Scenario: Unchanged file shows a muted "no changes" card
- **WHEN** the active Diff view targets a file whose contents match the resolved review base
- **THEN** the preview body shows a muted card stating that the file has no changes
- **AND** the card displays the resolved base ref
- **AND** the `@pierre/diffs` library is not invoked for that render

#### Scenario: Binary file shows a muted "binary file changed" card
- **WHEN** the active Diff view targets a binary file that differs from the resolved review base
- **THEN** the preview body shows a muted card identifying the file as a changed binary
- **AND** the card displays the resolved base ref
- **AND** the `@pierre/diffs` library is not invoked for that render

#### Scenario: Show document leaves the Diff preference alone
- **WHEN** the reader activates Show document on an unchanged file's card
- **THEN** that file opens in Rendered, or in Source when it has no Rendered view
- **AND** the stored preference remains Diff, so the next changed file opens in Diff

### Requirement: Diff view skips grammar highlighting above a size threshold

Diff SHALL export the test-overridable module-level byte constant `DIFF_MAX_HIGHLIGHT_BYTES` below the existing Pierre cutoffs. Text diffs meeting that threshold but below Pierre cutoffs SHALL use plaintext Pierre rendering with preserved diff interactions and a size explanation.

#### Scenario: Highlight-size calculation preserves Pierre interactions without tokenization
- **WHEN** patch bytes plus any blob sizes meet or exceed `DIFF_MAX_HIGHLIGHT_BYTES` but remain under `DIFF_MAX_BYTES` / `DIFF_MAX_LINES`
- **THEN** `@pierre/diffs` SHALL force plaintext with no grammar tokenization, preserving diff structure, word-level diffing, expand-context chevrons, Unified/Side by side, and Wrap
- **AND** a one-line notice SHALL explain disabled highlighting for size, consistent with lightweight fallback
- **AND** the byte threshold SHALL be an exported module-level constant below the existing cutoffs and overridable by tests

#### Scenario: A large-but-renderable diff renders via Pierre without grammar highlighting
- **WHEN** the diff endpoint returns a text payload whose size meets the highlight threshold but stays under the Pierre cutoffs
- **THEN** the diff renders via `@pierre/diffs` with the plaintext language
- **AND** word-level diffing, chevrons, and the Unified / Side by side toggle remain functional
- **AND** a one-line notice explains that highlighting was disabled

#### Scenario: Diffs under the highlight threshold keep syntax highlighting
- **WHEN** the diff endpoint returns a text payload under the highlight threshold
- **THEN** the diff renders with syntax-aware highlighting as before

## ADDED Requirements

### Requirement: Diff offers Unified and Side by side

Pierre-path Diff SHALL offer a Unified/Side by side toggle among the header's view options, with one global persisted preference, default Unified. Changing it MUST rerender from cached payload without a network round-trip or full document reload; fallback and non-Diff views SHALL omit it. Without room for two columns, Diff SHALL render Unified and hide the toggle, keeping the stored preference.

#### Scenario: The layout choice uses shared styling and independent persistence
- **WHEN** a Pierre-path Diff renders
- **THEN** its two-segment toggle SHALL have the view chooser's style
- **AND** Unified SHALL stack deletions above additions in classic Git shape; Side by side SHALL place deletions left and additions right
- **AND** one global preference SHALL persist in `localStorage` under a key distinct from `uatu:view-mode` and `uatu:view-layout`, defaulting Unified on first visit
- **WHEN** a segment is clicked
- **THEN** persistence MUST update immediately and the active diff MUST rerender in place using cached payload without fetch or full reload
- **AND** state-card and lightweight large-diff fallbacks SHALL omit the toggle, as SHALL every non-Diff view

#### Scenario: First visit defaults to Unified
- **WHEN** the user opens the Diff view for the first time on a fresh `localStorage`
- **AND** the diff renders via Pierre (not a fallback path)
- **THEN** a two-segment toggle is rendered with Unified active and Side by side inactive

#### Scenario: Clicking Side by side re-renders the diff in place
- **WHEN** the user clicks the Side by side segment of the toggle while a diff is rendered
- **THEN** the toggle indicates Side by side as active
- **AND** the active diff re-renders with Pierre's side-by-side layout using the already-cached payload
- **AND** no new fetch is made against `/api/document/diff`

#### Scenario: Diff-style preference persists across reload
- **WHEN** the user clicks Side by side
- **AND** reloads the page
- **AND** re-opens the Diff view
- **THEN** the toggle indicates Side by side as active and the diff renders side-by-side

#### Scenario: Fallback paths do not render the toggle
- **WHEN** the Diff view renders an `unsupported-no-git`, `unchanged`, `binary`, or large-diff lightweight-fallback state
- **THEN** no Unified / Side by side toggle is rendered

#### Scenario: Toggle does not appear outside the Diff view
- **WHEN** the active view-mode is Rendered or Source for any document
- **THEN** no Unified / Side by side toggle is rendered

#### Scenario: A phone shows Side by side as Unified
- **WHEN** the stored preference is Side by side and the preview is too narrow for Source and Rendered side by side
- **THEN** the diff renders unified and the toggle is hidden, below about 50 times the root text size (44 in a window less than 40 high)
- **WHEN** the preview is wide enough again
- **THEN** the diff renders side by side without user action

### Requirement: Diff text stays readable in both themes
Every syntax token SHALL have a contrast of at least 4.5:1 on each background a diff paints: unchanged, added and removed rows, and changed words, in both themes. The line numbers and the +/− counts SHALL reach the same contrast. Added and removed rows SHALL remain visibly tinted.

#### Scenario: Token on a changed word
- **WHEN** a comment lies inside a highlighted changed word in the light or dark theme
- **THEN** its contrast is at least 4.5:1

### Requirement: Diff marks changed words only between related lines
Diff SHALL mark the words that differ between a removed line and the added line paired with it only where the two share about half of their text. Lines that merely stand in the same place SHALL have the line's colour alone, in Unified and Side by side.

#### Scenario: A value changes
- **WHEN** `limit = 4810` becomes `limit = 4820` on a line
- **THEN** the number is marked on both lines

#### Scenario: A comment is replaced by code
- **WHEN** a comment is removed and an unrelated statement is added in its place
- **THEN** neither line has a marked word

### Requirement: Diff states a file's name and counts once
The preview header SHALL be the one place that names the diffed file and shows its counts, additions first. The diff body SHALL add its own file header only for a rename, where it shows the old and the new name without counts.

#### Scenario: Modified file
- **WHEN** a modified file is shown in Diff
- **THEN** its counts appear once, as `+7 −152` in the facts strip

#### Scenario: Renamed file
- **WHEN** a renamed file is shown in Diff
- **THEN** the diff body names both paths

### Requirement: Diff rows state their change without colour
Every added row SHALL carry a plus and every removed row a minus beside its code. In Unified, a file with both versions SHALL show the old and the new line number in columns of their own. The marks and numbers MUST NOT become part of the code that is selected, copied or found.

#### Scenario: Unchanged row below an insertion
- **WHEN** a line was inserted above an unchanged one in Unified
- **THEN** the unchanged row shows its old number and its new number, one higher

#### Scenario: New file
- **WHEN** a file without an old version is shown in Unified
- **THEN** there is one column of numbers

### Requirement: Diff rows read in order to assistive technology
Each diff row SHALL be read as its change, its line number and its code, in the order of the file. The number columns SHALL be hidden from assistive technology. In Side by side, each side SHALL be a group named for its version.

#### Scenario: Reading a changed line
- **WHEN** a screen reader reads a replaced line 3
- **THEN** it meets `Removed, old line 3:` with the old code, then `Added, line 3:` with the new code

### Requirement: Diff offers previous and next change
While a diff with changed rows is shown, the view options SHALL offer Previous change and Next change, also on Shift+F7 and F7, and between them how many changes there are. Each SHALL bring the next group of adjacent changed rows into view, continue from the other end past the last one, and announce its place among the changes. The place SHALL show between the buttons until the reader scrolls on. A terminal in focus SHALL keep F7.

#### Scenario: Stepping past the last change
- **WHEN** the last of three changes is shown and the reader chooses Next change
- **THEN** the first change is in view, `Change 1 of 3` is announced and `1 of 3` shows between the buttons
- **WHEN** the reader scrolls away
- **THEN** `3 changes` shows there again

#### Scenario: No rows to step through
- **WHEN** Rendered, Source, an explanatory card or the plain large-diff fallback is shown
- **THEN** neither control is shown

## REMOVED Requirements

### Requirement: Diff view exposes a Unified / Split layout toggle inside the diff body

**Reason**: The settings of a view sat in three places: in the toolbar, above the panes and inside the diff.

**Migration**: `Diff offers Unified and Side by side` replaces it, among the header's view options.

## RENAMED Requirements

- FROM: `### Requirement: Diff view honors the global Wrap preference`
- TO: `### Requirement: Diff view honors the Wrap choice`
