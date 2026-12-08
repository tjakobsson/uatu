## ADDED Requirements

### Requirement: The chat timeline removes rows that no longer have visible content

The shared chat timeline SHALL remove rendered rows for items that are no longer visible, even if an item with the same ID remains in the projection.

#### Scenario: An empty row with the old ID arrives between paints
- **GIVEN** a partial reply is visible
- **WHEN** its item is removed and an empty assistant item with the same ID arrives before the next paint
- **THEN** the old partial reply is removed from the visible timeline without requiring a conversation reload
