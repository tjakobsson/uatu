## ADDED Requirements

### Requirement: OpenCode context usage matches the TUI

For OpenCode, Chat SHALL measure the latest call's reported input, cache reads, cache writes, output and reasoning against the reporting model's total context capacity. It SHALL round the percentage to the nearest whole number. The expanded meter SHALL distinguish prompt size and model limits from the displayed total and explain why automatic compaction can occur before 100%.

#### Scenario: History and live updates use the same calculation

- **GIVEN** a model with 400,000 tokens of capacity and a 272,000-token input limit
- **WHEN** the latest call in a reopened conversation reports 30,000 input, 160,000 cache read, 10,000 cache write, 5,000 output and 3,000 reasoning tokens
- **THEN** the meter reads 52% and the detailed count is 208,000 of 400,000
- **AND** selecting another model for a future prompt does not change this reading
- **WHEN** the original model reports a new call with 202,000 total tokens
- **THEN** the meter reads 51%

#### Scenario: The reader inspects the input budget

- **GIVEN** a 200,000-token prompt including cached input, a 272,000-token input limit, a 128,000-token output limit and 400,000 tokens of capacity
- **WHEN** the reader expands the meter
- **THEN** it shows the prompt size, 74% of the input limit, both limits, total capacity and the reported token components
- **AND** it explains that automatic compaction can reserve room for the next prompt and reply

#### Scenario: Capacity is unknown

- **WHEN** OpenCode reports usage and an input limit but no total model capacity
- **THEN** Chat shows the token count without a total-capacity percentage
- **AND** the input limit remains available in the breakdown

#### Scenario: A completed compaction invalidates the previous reading

- **WHEN** OpenCode reports a completed compaction live or in history
- **THEN** Chat shows no pre-compaction reading while it waits for fresh usage
- **AND** the first subsequent measured call supplies the new reading
- **BUT** a running or failed compaction alone does not clear the reading
