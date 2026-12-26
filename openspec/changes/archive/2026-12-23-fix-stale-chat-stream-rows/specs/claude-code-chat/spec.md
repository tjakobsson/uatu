## ADDED Requirements

### Requirement: Completed Claude Code text blocks do not return to streaming

A complete assistant text block SHALL replace its streamed row, if present. Subsequent stream events for that block SHALL NOT recreate the row.

#### Scenario: A completed block is followed by late stream events
- **WHEN** a completed assistant text block arrives before its stream events have all arrived
- **THEN** the complete text is shown once and later start, delta, or stop events do not recreate a partial row for that block
- **AND** text for the next block can still stream even if the earlier completion is replayed
