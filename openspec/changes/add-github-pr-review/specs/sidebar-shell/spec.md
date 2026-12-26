## MODIFIED Requirements

### Requirement: Expanded panes keep usable content height
Every expanded pane SHALL keep its fixed chrome (header and any toolbar) plus a minimum content height of a few rows, or of its essential content where a pane marks one, in the stack allocation, in both resize gestures, and whenever the stack height changes. A collapsed pane SHALL show its header row only.

#### Scenario: Requests that do not fit shrink toward the minimums
- **WHEN** the expanded panes' stored heights exceed the stack
- **THEN** each pane keeps at least its minimum and the space above the minimums is shared in proportion to the stored heights
- **AND** when even the minimums do not fit, the panes split the stack in proportion to their minimums, after a pane with essential content has its own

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

#### Scenario: A pane's essential content is its minimum
- **WHEN** the Pull request pane shows a viewed pull request with a pending review at 1440×900, or is the expanded pane on a 390×844 touch device's Files tab
- **THEN** the pane is at least as tall as its summary and actions, so `Finish review (n)` and `Merge on GitHub ↗` are whole without scrolling
- **AND** when the stack is too short for every minimum, the other panes share what is left, none below the stack's 72px floor
