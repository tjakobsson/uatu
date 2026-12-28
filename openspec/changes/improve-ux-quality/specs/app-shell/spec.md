## Purpose
Keep what every surface of the workspace page shares the same everywhere: the keyboard focus ring, the skip links to each surface, the dividers between panels and the look of a chosen segment.

## ADDED Requirements

### Requirement: Keyboard focus has one visible ring
Every control that takes keyboard focus SHALL show the same ring: one colour, one width and one distance from the control, in both colour schemes. Where the surroundings would clip it, the same ring SHALL be drawn inside the control's edge. Controls SHALL use the interface's font family unless a rule names another.

#### Scenario: Focus moves through different surfaces
- **WHEN** the user moves keyboard focus between sidebar controls, preview controls, links in a document and chat controls
- **THEN** each shows a ring of the same colour, width and distance

#### Scenario: A pointer press shows no ring
- **WHEN** the user presses a button with a mouse or a finger
- **THEN** the browser's rule for visible focus decides, and the button shows no ring

### Requirement: Skip links lead to each surface
The page's first Tab stops SHALL be links to Files, Preview, Chat and, where the workspace has them, Terminal and the workspace switcher. They SHALL be visible while one of them has focus and out of sight otherwise. Following one SHALL bring that surface on screen and put focus in it.

#### Scenario: The first Tab press
- **WHEN** the user presses Tab on a freshly loaded page
- **THEN** the skip links become visible with the first one focused

#### Scenario: The surface is not showing
- **WHEN** the user follows the link to a collapsed sidebar, a collapsed Chat, a hidden or minimized terminal, or an inactive touch tab
- **THEN** that surface is shown the way its own control shows it, and focus is in it, for a terminal as soon as its shell opens

#### Scenario: To another workspace
- **WHEN** the user follows `Switch workspace` on a Hub's session page
- **THEN** the workspace switcher opens with focus in its search on desktop, and Escape returns focus to the control that opens it

#### Scenario: No terminal
- **WHEN** the workspace has no terminal backend
- **THEN** the link to Terminal is absent

### Requirement: Panel dividers are keyboard-operable separators
Every divider that resizes panels (sidebar width, sidebar panes, Chat, the terminal panel and its split panes, Source and Rendered in Both) SHALL be a focusable `separator` that states its orientation, value and limits, and SHALL be operable with the keyboard. It SHALL accept a pointer press across at least 12 CSS pixels whatever the thickness of the drawn line.

#### Scenario: Arrow keys move the divider
- **WHEN** a divider has focus and the user presses an arrow key along its axis
- **THEN** the boundary moves a step in that direction, a larger one with Shift, and stops at the limits a drag has
- **AND** the stated value follows, and the size is stored as a drag would store it

#### Scenario: Home and End go to the limits
- **WHEN** a divider has focus and the user presses Home or End
- **THEN** the panel takes its smallest or largest size

#### Scenario: A press beside the line
- **WHEN** the user presses within the 12-pixel band around a thinner line
- **THEN** the drag starts
- **AND** the band leaves the scrollbar and the controls beside the line usable

### Requirement: The selected segment stands out in both themes
Every segmented choice in the app SHALL mark its selected option with the same fill, clearly lighter than the control's track in the dark theme as in the light one, so the selection does not rest on text colour alone.

#### Scenario: A chooser in the dark theme
- **WHEN** the Files filter, the view chooser or a layout chooser is shown in the dark theme
- **THEN** the selected segment's fill is lighter than the track around it and has an outline
