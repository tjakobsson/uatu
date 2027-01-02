## MODIFIED Requirements

### Requirement: Background tasks are surfaced, stoppable, and wake the model

Background shell commands, subagents, and monitors SHALL be named, visible, stoppable, and inspectable while running, with reported progress. Live background work SHALL give the composer a state distinct from working and idle, keep prompting available, and count as working in Hub activity. Settled tasks SHALL show summary rows live and on replay. Ambient housekeeping MUST NOT count as background work; ambient agent runs SHALL stay listed and openable, excluded only from background-work state.

#### Scenario: Running tasks expose native progress and inspection before turn end
- **WHEN** Claude Code starts or reports on a background task, including during a running turn
- **THEN** it is listed at once with what it is doing, elapsed time, and tokens and tool uses as Claude Code reports them
- **AND** progress uses the latest agent note, including for agent tasks the model-written progress summary Claude Code produces when asked
- **AND** selecting an agent task opens its own transcript; selecting a shell task opens its command, elapsed time, and latest progress, plus output refreshed from the moment its location is known
- **AND** Stop remains available inside the inspection view

#### Scenario: Running-work lists respect discovery and manual collapse
- **WHEN** background-task or subagent lists gain running work, update, or are manually collapsed
- **THEN** when running work first appears in a desktop panel at least 36rem high, its list is expanded so inspection and Stop need no prior disclosure
- **AND** a list manually collapsed stays collapsed until all work it holds is over, even if further work starts

#### Scenario: Every settled task has a durable row and a conditional model wakeup
- **WHEN** a background task completes, fails, or is stopped
- **THEN** its summary appears live and on reopening as a settled task row linked to its launching step, never as stored notification markup
- **AND** if the model is not mid-turn, the workspace wakes the session to act on the notification as Claude Code's terminal client does

#### Scenario: Backgrounded work is visible after the turn ends
- **WHEN** a turn ends while a backgrounded command is still running
- **THEN** the composer shows a background-work state naming one running task
- **AND** the conversation still accepts a new prompt
- **AND** the workspace's activity summary reports it working

#### Scenario: Work that starts mid-turn is listed while the turn runs
- **WHEN** a running turn launches a backgrounded task and a subagent
- **THEN** the task is listed as running background work and the subagent appears in the subagents track before the turn ends

#### Scenario: Running work is reachable without disclosing the list
- **WHEN** a backgrounded task or a subagent starts in a conversation whose lists held no running work, in a desktop panel at least 36rem high
- **THEN** its list is shown expanded, with the entry's inspect and Stop controls reachable directly

#### Scenario: A list the user collapsed stays collapsed
- **WHEN** the user collapses a list while it holds running work, and further work starts in it
- **THEN** the list stays collapsed
- **AND** it expands again for work that starts after everything it held is over

#### Scenario: A running agent task is inspected
- **WHEN** the user selects a running background agent task
- **THEN** the subagent's transcript opens as a child of the conversation, updating as the agent works
- **AND** the view names the task, its latest progress note, elapsed time, and consumed tokens and tool uses
- **AND** the user can stop the task from the view

#### Scenario: A running shell task is inspected
- **WHEN** the user selects a running backgrounded shell command whose output location Claude Code has made known
- **THEN** a task view shows the command, elapsed time, latest progress, and the output produced so far
- **AND** the output refreshes while the task runs
- **AND** the user can stop the task from the view

#### Scenario: A finished background task reaches the reader and the model
- **WHEN** a backgrounded command completes
- **THEN** the timeline gains a row with the task's summary
- **AND** the agent produces a follow-up turn acting on it without a user prompt

#### Scenario: A reopened conversation replays the settled task
- **WHEN** a stored conversation whose transcript holds a background task's notification is reopened
- **THEN** the timeline shows the task's settled row with its status and summary, named by the step that launched it
- **AND** the notification's markup is not shown as a user message

#### Scenario: The user stops a background task
- **WHEN** the user stops a listed background task
- **THEN** the task is stopped in the session
- **AND** the timeline records it as stopped

#### Scenario: Ambient tasks stay out of the indicator
- **WHEN** the session runs a housekeeping task marked ambient
- **THEN** no background-work state is shown for it
- **AND** the workspace's activity summary does not report it working on their account
