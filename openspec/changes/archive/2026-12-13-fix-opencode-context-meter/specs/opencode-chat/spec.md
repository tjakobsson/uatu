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

## MODIFIED Requirements

### Requirement: Chat reports context usage and subagent cost

Where the context capability is declared, Chat SHALL show live context fill against the model limit and attribute each subagent's own-task model and tokens. Missing capability or usage SHALL not produce invented values or degrade other functionality.

#### Scenario: An agent declares or omits context reporting and a subagent has model or usage metadata
- **WHEN** an agent declares or omits context reporting, with or without available subagent model or usage metadata
- **THEN** Chat SHALL report how full the conversation's context window is, against the limit of the model that reported usage, falling back to the selected model only when the reporting model is unknown, and SHALL attribute each subagent with the model it ran and the tokens it consumed, where the agent declares the context capability.
- **AND** Each SHALL be gated on that declared capability: undeclared, the readout or figure is absent rather than empty, and its absence SHALL NOT degrade the rest.

#### Scenario: The reader opens a conversation, inspects context, or receives compaction and utilization reports
- **WHEN** the reader opens a conversation, inspects context, or receives compaction and utilization reports
- **THEN** The context report SHALL be legible without the user opening anything, and MAY expand to the breakdown the agent reports — input, cache, and output, or the agent's own categories when it reports them.
- **AND** It reports the live window fill after the latest model call, not lifetime spend and not a sum over a turn, and SHALL be populated when an existing conversation is opened, not only after a new turn is taken.
- **AND** When the agent reports that it compacted the conversation, the fill SHALL follow the post-compaction figure.
- **AND** Where the agent reports plan utilization, the readout MAY present it alongside the fill, distinct from it.

#### Scenario: A subagent executes one or several tasks, possibly launching descendants
- **WHEN** a subagent executes one or several tasks, possibly launching descendants
- **THEN** A subagent's attribution SHALL reflect the subagent's own session — a subagent may run a different model from its parent — and SHALL state the tokens that subagent consumed for the task the row represents, taken from its child session onto the launching conversation.
- **AND** Where the agent gives one subagent several tasks, each task's row SHALL state that task's tokens alone, and tokens consumed by subagents the subagent launched SHALL NOT be added to its row.
- **AND** The model MAY be shown before any usage is known.
- **AND** When the agent has not reported usage for a subagent, the row SHALL stay readable and SHALL NOT assert a figure it does not have.

#### Scenario: The context indicator reads without being opened
- **WHEN** a conversation has exchanged turns and the agent declares context reporting
- **THEN** the surface shows how full the context window is against the model's limit
- **AND** the fill is legible without expanding anything

#### Scenario: The fill never exceeds the window from a long turn
- **WHEN** a turn made many model calls against a partly full window
- **THEN** the presented fill is that of the latest call
- **AND** it is not the calls summed

#### Scenario: The indicator is populated on opening an existing conversation
- **WHEN** the user opens a conversation that already has assistant turns
- **THEN** the context fill is shown from that history, before any new turn

#### Scenario: The context breakdown expands
- **WHEN** the user opens the context indicator
- **THEN** it shows the input, cache, and output the agent reported, or the agent's own categories when reported

#### Scenario: A subagent row names its model and tokens
- **WHEN** a subagent has run and the agent reports its model and token counts
- **THEN** its row states which model it ran and how many tokens it consumed

#### Scenario: A subagent's second task states its own tokens
- **WHEN** a subagent that finished one task is given a further task
- **THEN** the second task's row states the tokens of the second task alone
- **AND** the first task's row is unchanged by it

#### Scenario: A subagent without reported usage stays readable
- **WHEN** a subagent has not yet reported usage, or the agent does not report it
- **THEN** the row still names the subagent and its status
- **AND** no token figure is asserted for it

#### Scenario: An undeclared context capability leaves nothing behind
- **WHEN** the agent does not declare the context capability
- **THEN** the context indicator and the subagent token figure are absent
- **AND** the capabilities the agent does declare are unaffected
