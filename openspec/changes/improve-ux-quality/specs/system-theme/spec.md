## ADDED Requirements

### Requirement: Themed surfaces take their colours from the token palette
Themed colors SHALL be expressed as CSS custom properties in the root token
block, with light and dark values resolved by the active scheme. Feature
styles SHALL reference tokens rather than scheme-specific color literals, so
a surface cannot be light in one scheme's layout and unreadable in the other.
Vendored theme stylesheets (rendered-Markdown styling, syntax-highlight token
colors) SHALL participate by pairing the light stylesheet with its dark
sibling, selected by the active scheme.

#### Scenario: Rendered document styling matches the scheme
- **WHEN** a Markdown or AsciiDoc document is previewed under the dark scheme
- **THEN** the rendered body uses the dark Markdown stylesheet
- **AND** fenced code blocks use the dark syntax-highlight palette

#### Scenario: The pinned preview header adapts to the scheme
- **WHEN** the preview header renders under the dark scheme
- **THEN** its opaque background is the dark surface token, not hardcoded white

#### Scenario: The file tree in the sidebar
- **WHEN** the Files pane is shown in either scheme
- **THEN** the tree has the sidebar's own surface colour, not one of its library's

### Requirement: Filled primary buttons share one colour

Every filled primary button in Chat, the workspace and the Hub pages SHALL take its background from the `--accent-fill` token, and its text SHALL have a contrast of at least 4.5:1 against it in both schemes, at rest and under the pointer.

#### Scenario: Primary buttons are compared across surfaces
- **WHEN** Send, a request's Allow once and the terminal's primary button show under one scheme
- **THEN** their enabled backgrounds are the same colour
- **AND** white text on it reaches 4.5:1 under the light and the dark scheme

### Requirement: Placeholder text is readable in every field

Every text field of the workspace and the Hub pages SHALL draw its placeholder in the one `--placeholder-text` colour, fully opaque, with a contrast of at least 4.5:1 against the field in both schemes.

#### Scenario: Placeholders are compared across surfaces
- **WHEN** Chat's message field, a search field and a Hub form's field show their placeholder under the light or the dark scheme
- **THEN** each placeholder has the same colour and reaches 4.5:1 against its field

### Requirement: Selected segments and switches stand out from their surroundings
The chosen part of a segmented control and the track of a switch SHALL have an edge or a fill with a contrast of at least 3:1 against what is around it, in both schemes, on and off, in the workspace and on the Hub pages. All segmented controls SHALL share one look for the chosen part.

#### Scenario: Chosen segment and switch that is off
- **WHEN** the view chooser and the Follow switch, off, are shown under the light or the dark scheme
- **THEN** the chosen segment's edge reaches 3:1 against the control's background
- **AND** the switch's track reaches 3:1 against the sidebar

## REMOVED Requirements

### Requirement: Themed surfaces read from the token palette

**Reason**: The preview header is opaque; the scenario about its translucent surface no longer holds.

**Migration**: `Themed surfaces take their colours from the token palette` replaces it.
