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
