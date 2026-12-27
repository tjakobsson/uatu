## ADDED Requirements

### Requirement: Expanded panes keep usable content height
Every expanded pane SHALL keep its fixed chrome (header and any toolbar) plus a minimum content height of a few rows in the desktop stack allocation, in both resize gestures, and whenever the stack height changes. A collapsed pane SHALL show its header row only.

#### Scenario: Requests that do not fit shrink toward the minimums
- **WHEN** the expanded panes' stored heights exceed the stack
- **THEN** each pane keeps at least its minimum and the space above the minimums is shared in proportion to the stored heights
- **AND** when even the minimums do not fit, the panes split the stack in proportion to their minimums

#### Scenario: Requests that fit
- **WHEN** the expanded panes' stored heights fit the stack
- **THEN** each pane keeps its stored height and the Files pane (or, when it is folded or hidden, the last expanded pane) takes the spare height

#### Scenario: A collapsed Files pane is its header only
- **WHEN** the Files pane is collapsed, in either mode
- **THEN** neither its toolbar nor its tree shows

#### Scenario: A resize stops at the minimum
- **WHEN** the user drags a pane boundary toward a pane's minimum
- **THEN** that pane stops at its minimum; collapsing the pane remains the way to reclaim its space

#### Scenario: A drag in a fitted stack moves only its boundary
- **WHEN** the user drags a pane boundary, with the resizer or a coarse pointer's header, while the stack is fitted below the stored heights
- **THEN** the boundary follows the pointer, only the two panes beside it change height, and every other pane keeps its fitted height
- **AND** the stored heights are set so the next fit shows the same layout
- **WHEN** the two panes cannot both keep their minimums
- **THEN** the boundary does not move and no height is stored

#### Scenario: The stack refits when its height changes
- **WHEN** the window is resized, the mode changes, or touch mode's Files tab comes forward
- **THEN** the panes are fitted again to the stack's new height
- **AND** the fit leaves the stored heights as the user asked for them, so a window shrunk and then restored shows the panes at their stored heights again

### Requirement: The Files pane's chrome is one header row and one toolbar row
The Files pane SHALL spend one header row (title, count, options and pane actions) and one slim toolbar row (All / Recent / Changed and the filename filter) before its tree or Recent list. Recent rows SHALL be one line each. The build identifier SHALL sit under the connection status in the sidebar header, not in a footer row.

#### Scenario: Desktop Files pane
- **WHEN** the Files pane is shown at the default sidebar width
- **THEN** the header row holds the title, the count and the pane actions, and one toolbar row under it holds the view control and the filter field
- **AND** the toolbar wraps to a second row only when the sidebar is too narrow for both
- **AND** the filter's clear control shows inside the field only while it holds text

#### Scenario: Touch Files pane
- **WHEN** the Files pane is shown in touch mode
- **THEN** the filter is a search button at the toolbar's end until it is opened or holds a query; opening it focuses the field, and leaving it empty (or Escape on an empty field) folds it again

#### Scenario: Recent rows
- **WHEN** Recent lists files at any width
- **THEN** each row is one line, about 32px tall on desktop and 44px in touch mode: the filename, its containing path muted and truncated, and the write age
- **AND** the list's windowing uses the same row height
