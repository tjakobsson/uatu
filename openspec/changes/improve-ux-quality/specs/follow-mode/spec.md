## ADDED Requirements

### Requirement: Follow is one visible session-level switch

The browser UI SHALL expose a Follow toggle that controls one piece of session state — a boolean `followEnabled`. Its presentations SHALL be the Follow chip and the collapsed sidebar rail's icon control, with exactly one visible according to sidebar state. Desktop mode shows the chip in its own sidebar row; touch mode shows it beside `Search in files`.

#### Scenario: Both Follow presentations expose the same accessible state
- **WHEN** the sidebar shows the Follow chip or its collapsed-rail counterpart
- **THEN** the visible control MUST reflect `followEnabled` exactly via `aria-pressed`: `"true"` when on and `"false"` when off
- **AND** beyond these two presentations there SHALL be no other UI-visible representation of Follow's state
- **AND** both presentations MUST be reachable by mouse, touch, and keyboard following existing chip-control conventions

#### Scenario: Chip aria-pressed mirrors the session state
- **WHEN** the SPA boots and `followEnabled` is `true`
- **THEN** the Follow chip's `aria-pressed` attribute reads `"true"`
- **AND** clicking the chip flips `followEnabled` to `false`
- **AND** the chip's `aria-pressed` attribute reads `"false"` after the click is processed

#### Scenario: Chip is keyboard-operable
- **WHEN** the Follow chip has keyboard focus
- **AND** the user presses Space or Enter
- **THEN** `followEnabled` toggles
- **AND** the chip's `aria-pressed` attribute updates to match

#### Scenario: Rail presentation stays in sync with the chip
- **WHEN** `followEnabled` is toggled via the rail control, and the user then expands the sidebar
- **THEN** the Follow chip's `aria-pressed` reflects the value set from the rail
- **AND** collapsing again shows the rail control with the same pressed state

#### Scenario: Touch mode shows Follow without a menu
- **WHEN** the Files tab is shown in touch mode
- **THEN** the Follow chip is visible beside the search button, on one row and at least 44px tall, and one tap switches it
- **AND** it reads `Follow latest change` where the row has room and `Follow latest` where not (`Follow paused` while a pause is being noticed), and its accessible name stays `Follow latest change`

#### Scenario: Desktop keeps its Follow row
- **WHEN** the sidebar is expanded in desktop mode
- **THEN** the Follow chip is in its own row under the sidebar header

#### Scenario: The switch says what it follows
- **WHEN** the Follow chip or its rail counterpart is shown
- **THEN** it is named `Follow latest change`, and its tooltip says what its current state does

#### Scenario: A choice that pauses Follow is noticed
- **GIVEN** Follow is on
- **WHEN** the user chooses what to show, for example a file in the tree, and Follow turns off
- **THEN** the chip's label reads `Follow paused` for about five seconds and a screen reader hears it once
- **AND** switching Follow off with the chip itself, or opening a page with Follow off, shows no such label

## REMOVED Requirements

### Requirement: Follow toggle exposes a single session-level boolean
**Reason**: Follow leaves the touch sidebar menu and stands beside the search button. "Follow is one visible session-level switch" replaces this requirement and keeps its other rules.
**Migration**: None; the stored state is unchanged.
