# Spec Delta

## ADDED Requirements

### Requirement: Claude transcripts of several gigabytes stay readable

Reading a Claude Code transcript SHALL NOT hold the whole file as one string or buffer, so a transcript beyond the runtime's limits stays readable. A transcript read or existence check that a decision depends on (resumed crons, revert-commit recovery, the paused-wakeup listing, whether a session start resumes) MUST report a failure other than a missing file.

#### Scenario: A resumed session reads its rebuilt crons without rereading the transcript
- **WHEN** a conversation that was just opened is resumed
- **THEN** its rebuilt crons are read from the conversation's existing transcript reading, reading only bytes appended since
- **AND** the transcript is never read as one string

#### Scenario: Recovery of an interrupted revert commit reads only as far as its answer
- **WHEN** a restart finds a revert commit that may not have reached its fork
- **THEN** the fork's transcript is scanned in bounded chunks until a turn past the boundary is found or the file ends
- **AND** the outcome is the same as reading the whole transcript

#### Scenario: An unreadable transcript is reported
- **WHEN** a transcript exists but cannot be read while restoring a resumed session's crons or recovering a revert commit
- **THEN** the failure is logged without transcript content and the read is treated as empty, as before

#### Scenario: An unreadable transcript is reported once when listing paused wakeups
- **WHEN** listing a conversation's paused wakeups fails to read its transcript for a reason other than its absence
- **THEN** the failure is logged by error code, once until its code changes or the conversation's history is read successfully
- **AND** a check of the session's details, which samples the transcript, does not make the same failure log again

#### Scenario: A transcript whose existence cannot be checked is reported at session start
- **WHEN** starting a session finds that the transcript's existence check fails with an error other than a missing file
- **THEN** the failure is logged without transcript content and the start does not resume that transcript, as before

### Requirement: Huge Claude transcripts stay within a memory ceiling

For huge transcripts of up to 2 million timeline rows, and up to 64 MiB of remembered tool inputs and scheduled wakeups, a workspace session SHALL hold under 512 MiB for them, except while their rows cannot be written to disk. It SHALL then keep the rows in memory and log a warning, so the conversation still opens.

#### Scenario: A huge transcript stays within the memory ceiling
- **WHEN** a workspace session opens and pages a Claude transcript of several gigabytes within those bounds
- **THEN** the memory it holds for Claude transcripts stays under 512 MiB
- **AND** pages are read from a normalized item log, with bytes read per page bounded by the page

#### Scenario: The rows of a huge transcript cannot be written to disk
- **WHEN** the disk is full or the state directory is not writable while a huge transcript is read
- **THEN** the conversation opens with every row, kept in memory even past 512 MiB
- **AND** a warning without conversation content is logged

### Requirement: Undo and redo do not reread a Claude transcript

Moving a staged revert boundary (undo, redo, restore) and changing model attribution SHALL NOT reread, reparse or renormalize a retained Claude transcript. Pages after such a change SHALL equal the pages a full reread would produce.

#### Scenario: Undo and redo on a long transcript
- **WHEN** the user undoes and redoes turns of a retained long conversation
- **THEN** no transcript bytes are read and no entries are normalized again
- **AND** each page shows exactly the turns before the boundary

#### Scenario: Attribution changes without a reread
- **WHEN** the conversation's model selection or the model catalog changes
- **THEN** pages show the new attribution without the transcript being reread

### Requirement: A large Claude transcript opens newest first

When a Claude transcript has no valid cached reading, opening it SHALL show the newest part of the conversation first, without an older-history cursor, while a background pass reads the rest; older history SHALL become available when the pass finishes. A cached reading SHALL be kept on disk only in a user-private, size-capped location and SHALL be used only while it still matches the transcript.

#### Scenario: First open without a cache
- **WHEN** a multi-gigabyte transcript with no cached reading is opened
- **THEN** the newest turns appear before the whole file has been read, with no Load older
- **AND** once the background pass finishes the page refreshes and Load older appears

#### Scenario: Reopening with a valid cache
- **WHEN** a transcript whose cached reading still matches is opened after a restart
- **THEN** only bytes appended since the cached reading are read

#### Scenario: A cached reading no longer matches
- **WHEN** the transcript was replaced, truncated, or rewritten before the cached offset, or the cache's format version changed
- **THEN** the cached reading is discarded and the transcript is read again from the beginning

#### Scenario: The cache stays bounded and private
- **WHEN** cached readings exceed the size cap
- **THEN** the least recently used are removed
- **AND** the cache directory is readable only by its owner

## MODIFIED Requirements

### Requirement: Claude transcript paging reuses unchanged native history

Native Claude history SHALL be read incrementally: a retained transcript SHALL process only lines appended since its last read, and pages, reversible turns and paused wakeups SHALL share that processing. Retention SHALL be bounded and isolated by workspace and transcript identity, including children and forks. Reads MUST preserve order, parent/child separation, accounting, model attribution, revert boundaries and cursor correctness, and SHALL NOT start a turn or wait for the optional catalog.

#### Scenario: Repeated reads reuse processing only within verified limits
- **WHEN** a native transcript is paged repeatedly, reopened, or evicted from retention
- **THEN** a retained transcript is not reread, reparsed, or renormalized from its beginning on each read
- **AND** eviction falls back to an authoritative read from the beginning without content loss

#### Scenario: Mutations and uncertain freshness require authoritative reconciliation
- **WHEN** a transcript is replaced, truncated or deleted
- **THEN** its retained processing is rebuilt from the beginning before it is returned as current
- **AND** a moved revert boundary or a changed model attribution is applied to the retained processing without rebuilding it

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
