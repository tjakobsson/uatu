# Spec Delta

## MODIFIED Requirements

### Requirement: Claude transcript paging reuses unchanged native history

Native Claude history SHALL be read incrementally: a retained transcript SHALL process only lines appended since its last read, and pages, reversible turns and paused wakeups SHALL share that processing. Retention SHALL be bounded and isolated by workspace and transcript identity, including children and forks. Reads MUST preserve order, parent/child separation, accounting, model attribution, revert boundaries and cursor correctness, and SHALL NOT start a turn or wait for the optional catalog.

#### Scenario: Repeated reads reuse processing only within verified limits
- **WHEN** a native transcript is paged repeatedly, reopened, or evicted from retention
- **THEN** a retained transcript is not reread, reparsed, or renormalized from its beginning on each read
- **AND** eviction falls back to an authoritative read from the beginning without content loss

#### Scenario: Mutations and uncertain freshness require authoritative reconciliation
- **WHEN** a transcript is replaced, truncated, deleted, its revert boundary moves, or its model attribution changes
- **THEN** its retained processing is rebuilt from the beginning before it is returned as current

#### Scenario: In-place rewrites are detected from the file's evidence
- **WHEN** a transcript is rewritten in place so that its size stays the same with a new modification time, or its first bytes, the bytes before the processed offset, or the edge bytes of a pending partial line differ
- **THEN** its retained processing is rebuilt from the beginning before it is returned as current
- **AND** a rewrite that leaves all of that evidence unchanged is reconciled the next time the file changes detectably

#### Scenario: Catalog-dependent history values remain explicitly unknown
- **WHEN** history is available but reliable catalog metadata has not arrived
- **THEN** available content is displayed and catalog-dependent readouts remain explicitly unknown until reliable metadata arrives

#### Scenario: Adjacent pages share unchanged transcript work
- **WHEN** a user requests several pages from a retained transcript
- **THEN** later pages are served without processing transcript lines again
- **AND** messages and usage remain correctly ordered and attributed

#### Scenario: Appends are processed incrementally
- **WHEN** the agent appends lines to a retained transcript between reads
- **THEN** the next read reads and processes only the appended bytes and complete lines
- **AND** a trailing partial line is read once and processed once it is complete

#### Scenario: A running session's transcript loads while it is written
- **WHEN** a long transcript is appended to continuously while a client opens it
- **THEN** the read returns a page from a consistent prefix of the transcript without waiting for the writes to pause

#### Scenario: Transcript changes outside the current browser
- **WHEN** a transcript is appended, replaced, truncated, deleted, or detectably rewritten by the provider or another client
- **THEN** subsequent history reads reconcile the changed source
- **AND** no stale completed history is returned as authoritative within the file evidence above

#### Scenario: Native history is available before the model catalog
- **WHEN** a stored conversation can be read but its optional model catalog is still loading
- **THEN** its transcript becomes readable without starting a turn or waiting for that catalog
- **AND** unresolved model-dependent values are presented as unknown until resolved

#### Scenario: A subagent's session and history share its transcript reading
- **WHEN** a finished subagent run is opened and its session details and history are read repeatedly
- **THEN** its transcript is read once and later reads are answered from that reading
- **AND** a run whose parent is not an accepted session stays unreadable

#### Scenario: A large session keeps the subagent being read
- **WHEN** a session larger than the retention budget is read along with one of its subagent runs
- **THEN** both readings stay retained while that run is read
