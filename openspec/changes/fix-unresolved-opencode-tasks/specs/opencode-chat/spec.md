## MODIFIED Requirements

### Requirement: Complete native worker history repairs recoverable unresolved state

Fresh complete owned OpenCode V2 agent history and current execution evidence SHALL recover Working for a uniquely attributable active occurrence after an event-stream reconnect. Finished occurrences SHALL NOT compete with the current run; ambiguous running occurrences SHALL compete. Recovery SHALL preserve native notification ordering, revoked Stop authorization, post-gap observation verification and shell identity restrictions.

#### Scenario: Every recovery preserves ordering and authorization
- **WHEN** native worker recovery is evaluated
- **THEN** an older dated pending notification SHALL NOT invalidate a launch that begins after that notification
- **AND** recovered activity SHALL NOT restore revoked Stop authorization
- **AND** inventory-only last-seen observations SHALL NOT survive an observation gap without fresh verification
- **AND** shell recovery SHALL retain its existing native identity restrictions

#### Scenario: Same active execution after reconnect
- **WHEN** fresh complete owned history and active inventory uniquely identify the same agent execution after reconnect
- **THEN** its row becomes Working without duplicating the worker or restoring revoked Stop authority

#### Scenario: Resumed child with an older finished occurrence
- **WHEN** a child resumes after a completed occurrence and its older dated notification remains pending
- **THEN** the new unambiguous execution can remain Working beside the finished occurrence
- **AND** tied, straddling or clock-incomplete competing executions remain conservative

#### Scenario: Inventory observation becomes unavailable after disconnect
- **WHEN** the stream closes and fresh evidence cannot verify current activity
- **THEN** a cached inventory-only last-seen timestamp is not presented as continuing evidence

### Requirement: Explicit child outcomes settle only their uniquely attributed occurrence

Complete owned child history with an explicit native idle outcome SHALL recover Completed for `succeeded`, Failed for `failed`, and Stopped for `interrupted` only for one unambiguous occurrence with unchanged parent/child counters through publication. Changed counters SHALL leave that inferred outcome Unresolved without retrying or failing the parent read. Recovery SHALL fabricate no parent result ID, summary or report timestamp and SHALL NOT override an explicit parent report.

#### Scenario: Every outcome attribution enforces execution boundaries
- **WHEN** a child outcome is evaluated for attribution
- **THEN** its complete admission window MUST lie strictly after the preceding idle boundary, if any, and before the first enclosing idle boundary
- **AND** potentially overlapping occurrences, including already-terminal occurrences and unknown admission windows, MUST block attribution
- **AND** a later invocation positively separated by its native start and an intervening boundary SHALL NOT block an earlier proven outcome merely because its acceptance clock is missing
- **AND** bare idle, unknown outcomes and aggregate session activity SHALL NOT prove a task result

#### Scenario: Parent notification is missing
- **WHEN** complete owned child history uniquely attributes an explicit succeeded, failed or interrupted outcome to a launcher with no parent notification and its recorded parent/child counters remain unchanged through publication
- **THEN** reload and reconnect recover its corresponding terminal status without an extra unresolved row or invented report content

#### Scenario: Attribution is ambiguous
- **WHEN** clocks are missing, tied, malformed or straddling, ownership is unverified, or another occurrence could share the interval
- **THEN** the outcome does not settle that occurrence

#### Scenario: Child has separate executions
- **WHEN** native admission windows and idle boundaries uniquely separate multiple executions of one child and its recorded parent/child counters remain unchanged through publication
- **THEN** each explicit outcome settles only its matching occurrence
- **AND** a later clock-incomplete invocation with a proven later native start remains unresolved without blocking the earlier outcome

#### Scenario: A resumed child keeps changing during recovery
- **WHEN** a resumed child has an older uniquely attributable finished run and new native observations change that child's counter during recovery
- **THEN** the older inferred outcome SHALL remain Unresolved until a separate read spans an unchanged interval
- **AND** the parent history read SHALL finish without retrying that outcome or waiting for the child to become quiet
- **AND** independently verified activity for the current run SHALL remain unaffected

#### Scenario: A missing report precedes later reported runs of a reused child
- **WHEN** complete owned native history uniquely separates three runs, the first has an explicit succeeded outcome but no parent report, and the later completed reports uniquely match terminal child responses in their proven execution intervals
- **THEN** recovery across unchanged counters SHALL produce one canonical finished row for each run without a cascading unresolved launch or duplicate notification row
- **AND** later explicit report IDs and summaries SHALL remain attached to their matching runs
- **AND** no parent report ID, summary or timestamp SHALL be invented for the native-only outcome
- **AND** ambiguous or overlapping execution intervals SHALL remain conservative regardless of matching descriptions

#### Scenario: A stored report is delivered after later executions
- **WHEN** an earlier run's parent report is delivered only after later executions have ended
- **THEN** delivery time and the count of preceding idle boundaries SHALL NOT exclude the earlier run or assign its report to a later run
- **AND** exact terminal-response correlation SHALL require a unique match and an unambiguous owned execution interval
- **AND** missing or duplicate response matches SHALL remain uncorrelated rather than guessed

### Requirement: Worker status checks are bounded and recover automatically

Worker recovery SHALL be read-only and automatic, preserving existing probe budgets and backoff. Checking status… SHALL count under Unresolved and end within a finite deadline even when reads fail or hang. A Checking window that ends without a read result SHALL return each row to the evidence it had before the check, and neither Checking status… nor its deadline SHALL grant saved-dismissal eligibility. No worker Check again control SHALL be introduced.

#### Scenario: A task cannot be observed
- **WHEN** a task is unobservable
- **THEN** it shows Status unavailable, with a truthful last-seen time when known
- **AND** it shows no live execution animation and no growing execution timer

#### Scenario: Verification fails or exhausts its cycle
- **WHEN** current verification fails, exceeds its deadline or finishes inconclusively within the bounded recovery cycle
- **THEN** Checking status… ends and a row whose read failed shows Status unavailable · last seen followed by the last verified observation time, or explicitly states that last-seen time is unavailable
- **AND** a Checking window that expires or ends inconclusively returns each row to its pre-check evidence: an unverified row of an active session keeps Session active · task unverified, and an unobservable task shows Status unavailable · last seen as before
- **AND** neither Checking status… nor its deadline makes a row eligible for saved dismissal
- **AND** neither elapsed waiting time nor a stale launch timestamp is presented as ongoing execution

#### Scenario: Authoritative evidence later returns
- **WHEN** new worker evidence or normal reconnect/navigation recovery verifies current activity after status became unavailable
- **THEN** the row and count recover automatically without a manual status action, restart or native mutation
- **AND** unrelated events do not create unbounded probing or permanent Checking status…
