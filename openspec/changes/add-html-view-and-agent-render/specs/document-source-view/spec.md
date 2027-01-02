# Spec Delta

## MODIFIED Requirements

### Requirement: Per-document Source/Rendered view toggle in the preview header

The preview header SHALL expose a per-document segmented radio chooser using the existing Mode toggle's visual language: Rendered/Source/Diff for Markdown, AsciiDoc and HTML, and Source/Diff only for text/source files. The chooser SHALL remain usable in split layouts and respect the preview-kind and preference-fallback rules below.

#### Scenario: View segments reflect document kind and preview context
- **WHEN** the active document is text/source (for example `.ts`, `.py`, `.json`)
- **THEN** Rendered SHALL NOT appear because there is no separate rendered representation

#### Scenario: Non-document and binary previews suppress view segments
- **WHEN** a non-document commit view, review-score view, empty state, or binary "preview unavailable" preview is active
- **THEN** the chooser SHALL NOT appear

#### Scenario: An unavailable view preference falls back for any document kind
- **WHEN** a document kind cannot provide the persisted preferred view
- **THEN** it SHALL fall back to the first segment (Source for text/source, Rendered for Markdown/AsciiDoc/HTML) without overwriting the preference

#### Scenario: A split view keeps Diff and future single-view choices reachable
- **WHEN** side-by-side or stacked layout is active
- **THEN** the chooser SHALL remain visible so Diff can replace both panes
- **AND** clicking Source or Rendered SHALL update the persisted preference for the next return to single layout without changing visible split content

#### Scenario: Chooser appears with three segments for Markdown documents
- **WHEN** the active preview is a Markdown document
- **AND** the active layout is single
- **THEN** the preview header displays the view chooser with Rendered, Source, and Diff segments

#### Scenario: Chooser appears with three segments for AsciiDoc documents
- **WHEN** the active preview is an AsciiDoc document
- **AND** the active layout is single
- **THEN** the preview header displays the view chooser with Rendered, Source, and Diff segments

#### Scenario: Chooser appears with three segments for HTML documents
- **WHEN** the active preview is an HTML document (`.html` or `.htm`)
- **THEN** the preview header displays the view chooser with Rendered, Source, and Diff segments
- **AND** the layout chooser is not shown, so HTML documents use the single layout

#### Scenario: Chooser appears with Source and Diff for text / source files
- **WHEN** the active preview is a text or source file (for example `.ts`, `.py`, `.json`)
- **THEN** the preview header displays the view chooser with Source and Diff segments only
- **AND** the Rendered segment is not shown

#### Scenario: Chooser is hidden for non-document previews
- **WHEN** the active preview is a commit view, review-score view, or the empty state
- **THEN** the view chooser is not rendered in the preview header

#### Scenario: Chooser stays visible in split layouts so Diff remains reachable
- **WHEN** the active layout is side-by-side or stacked
- **AND** the active preview is a Markdown or AsciiDoc document
- **THEN** the view chooser is rendered in the preview header with all three segments
- **AND** the Diff segment is clickable

#### Scenario: Clicking Source or Rendered while in split updates the preference without changing visible content
- **WHEN** the active layout is side-by-side or stacked
- **AND** the user clicks the Source or Rendered segment in the view chooser
- **THEN** the persisted view-mode preference updates to the clicked segment
- **AND** the visible split content does NOT change (both panes remain rendered)

#### Scenario: Persisted preference not available for kind falls back to first available segment
- **WHEN** the persisted view preference is Rendered
- **AND** the active document is a text / source file (no Rendered segment is shown)
- **THEN** the chooser indicates Source is active
- **AND** the persisted preference value is unchanged

## ADDED Requirements

### Requirement: Narrow preview headers replace the segmented view control with a View menu

At viewport widths of 640px and narrower (a width rule, independent of touch or desktop mode), and in a touch split's Preview pane of that width, the preview header SHALL replace the segmented view control and the Wrap button with one icon button in its top-right corner that opens a View menu of the same views and the Wrap preference.

#### Scenario: A narrow header shows one corner button instead of the segmented control
- **WHEN** the viewport is 640px wide or narrower and the active preview offers a view chooser
- **THEN** the segmented control and the Wrap button are not shown
- **AND** an icon button of at least 44px sits in the header's top-right corner, named "View: " followed by the current view
- **AND** at wider viewports the button is not shown and the segmented control works as before

#### Scenario: Choosing a view from the menu
- **WHEN** the user opens the View menu on a Markdown document
- **THEN** it lists Rendered, Both, Source and Diff as radio items with the current view checked
- **AND** choosing Source applies it, closes the menu and returns focus to the button
- **AND** an HTML file's menu lists no Both, and a text or source file's only Source and Diff

#### Scenario: Wrap lives in the menu for views that wrap
- **WHEN** the current view is Both, Source or Diff
- **THEN** the menu ends with a "Wrap long lines" checkbox item reflecting the wrap preference, and choosing it toggles wrapping and closes the menu
- **AND** in Rendered the item is absent

#### Scenario: The menu is keyboard- and tap-dismissible
- **WHEN** the menu is open
- **THEN** the arrow, Home and End keys move between items
- **AND** Escape or a tap outside closes it, and Escape returns focus to the button
- **AND** a tap inside a rendered HTML page's sandboxed frame, which this page never sees, closes it too

#### Scenario: No chooser, no button
- **WHEN** the segmented control would be hidden (commit, empty, binary or image previews)
- **THEN** the menu button is hidden too
